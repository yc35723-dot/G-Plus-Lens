import { buildUploadUrl, normalizeLang, submitImageForm } from './shared/lens.js';
import { computePopupBounds } from './shared/window.js';
import { computeCrop } from './shared/geometry.js';
import { pickLargestImage } from './shared/target.js';
import { isPdfUrl } from './shared/pdf.js';
import { googleFollowupMode, isGoogleAiModePage } from './shared/lens-query-url.js';
import { readSettings } from './shared/settings.js';
import { readQuickSearches, buildQuickPrompt, QUICK_SEARCH_KEY } from './shared/quick-search.js';

const PENDING_KEY = 'gplens:pending';
const OVERLAYS_KEY = 'gplens:overlays';
const LEGACY_SHOTS_KEY = 'gplens:shots';
const POPUP_KEY = 'gplens:popup';
const FOLLOWUP_KEY = 'gplens:followup';
const AI_KEY = 'gplens:ai';
const MENU_PAGE = 'gplens-page';
const MENU_IMAGE = 'gplens-image';
const VIEWER_PATH = 'viewer/viewer.html';
const QUICK_EDITOR_PATH = 'quick-search/quick-search.html';
const AI_MODE_PATH = 'https://www.google.com/ai';
const AI_QUERY_FILE_NAME = 'screenshot.png';
const HOST_ID = 'gplens-overlay-host';
const MIN_SELECTION = 12;
const LENS_PAGE_TIMEOUT = 20000;
const FOLLOWUP_JOB_TIMEOUT = 60000;
const AI_JOB_TIMEOUT = 60000;
const AI_COMPOSER_TIMEOUT = 20000;
const AI_PASTE_TIMEOUT = 5000;
const AI_TYPE_SETTLE = 300;
const AI_SUBMIT_TIMEOUT = 30000;
// The AI Mode composer is rendered in a fresh document for each URL Google navigates through
// (/ai → /search?udm=50&aep=…&sei=… and then the result page). Each document used to paste the
// same screenshot again; Google then reports duplicate uploads. Only the first document pastes:
// the attachment survives the in-app navigations, later documents only type and submit.
const AI_MAX_PASTES = 1;
const followupClaims = new Set();
let popupStateQueue = Promise.resolve();
let aiJobQueue = Promise.resolve();
const t = (name) => chrome.i18n.getMessage(name) || name;

function userError(message) {
  const error = new Error(message);
  error.userMessage = message;
  return error;
}

function resultError(error, fallbackKey) {
  return error?.userMessage || t(fallbackKey);
}

async function withPopupStateLock(callback) {
  const previous = popupStateQueue;
  let release;
  popupStateQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await callback();
  } finally {
    release();
  }
}

function rebuildMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_PAGE,
      title: t('menuSearch'),
      contexts: ['page', 'selection', 'link', 'frame', 'video', 'audio', 'editable'],
    });
    chrome.contextMenus.create({
      id: MENU_IMAGE,
      title: t('menuSearchImage'),
      contexts: ['image'],
    });
  });
}

async function isIncognitoAccessAllowed() {
  try {
    return await chrome.extension.isAllowedIncognitoAccess();
  } catch (error) {
    console.error('Unable to check incognito access:', error);
    return false;
  }
}

async function guideIncognitoAccess() {
  try {
    await chrome.runtime.openOptionsPage();
  } catch (error) {
    console.error('Unable to open settings for incognito access:', error);
  }
}

chrome.runtime.onInstalled.addListener(rebuildMenus);
chrome.runtime.onStartup.addListener(rebuildMenus);
rebuildMenus();

chrome.action.onClicked.addListener((tab) => {
  startFreeze(tab).catch((error) => console.error('Unable to start G+Lens:', error));
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id == null) return;
  if (info.menuItemId === MENU_IMAGE) {
    searchImage(tab, info).catch((error) => {
      console.error('Unable to search the selected image:', error);
      startFreeze(tab).catch((startError) => console.error('Unable to start G+Lens:', startError));
    });
    return;
  }
  if (info.menuItemId === MENU_PAGE) {
    startFreeze(tab).catch((error) => console.error('Unable to start G+Lens:', error));
  }
});

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg) return false;

  if (msg.type === 'gplens:followup-ready') {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || sender.frameId !== 0) {
      respond({ config: null });
      return false;
    }
    handleFollowupReady(tabId, sender.url || sender.tab.url).then(
      (result) => respond(result),
      (error) => {
        console.error('Unable to provide the early Google Lens page query:', error);
        respond({ config: null, error: 'Unable to retrieve the page query.' });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:ai-claim') {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || sender.frameId !== 0 || typeof msg.requestId !== 'string') {
      respond({ status: 'missing' });
      return false;
    }
    claimAiPaste(tabId, msg.requestId).then(
      (status) => respond({ status }),
      (error) => {
        console.error('Unable to claim the G+Lens AI Mode screenshot slot:', error);
        respond({ status: 'missing' });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:ai-release') {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || sender.frameId !== 0 || typeof msg.requestId !== 'string') {
      respond({ ok: false });
      return false;
    }
    releaseAiPaste(tabId, msg.requestId).then(
      (released) => respond({ ok: true, released }),
      (error) => {
        console.error('Unable to release the G+Lens AI Mode screenshot slot:', error);
        respond({ ok: false });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:ai-submitted') {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || sender.frameId !== 0 || typeof msg.requestId !== 'string') {
      respond({ ok: false });
      return false;
    }
    markAiJobSubmitted(tabId, msg.requestId).then(
      (marked) => respond({ ok: true, marked }),
      (error) => {
        console.error('Unable to record the G+Lens AI Mode submission:', error);
        respond({ ok: false });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:ai-done') {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || sender.frameId !== 0 || typeof msg.requestId !== 'string') {
      respond({ ok: false });
      return false;
    }
    removeAiJobIfMatches(tabId, msg.requestId).then(
      (removed) => respond({ ok: true, removed }),
      (error) => {
        console.error('Unable to clear the G+Lens AI Mode query state:', error);
        respond({ ok: false });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:ai-fallback') {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || sender.frameId !== 0 || typeof msg.requestId !== 'string') {
      respond({ ok: false });
      return false;
    }
    const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'client-failed';
    fallbackAiToLens(tabId, msg.requestId, reason).then(
      (fellBack) => respond({ ok: true, fellBack }),
      (error) => {
        console.error('Unable to fall back from AI Mode to Google Lens:', error);
        respond({ ok: false });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:quick-search-list') {
    if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0) {
      respond({ items: [] });
      return false;
    }
    readQuickSearches(chrome.i18n.getUILanguage()).then(
      (items) => {
        const list = items.map(({ id, name, noScreenshot, attachPageLink }) => ({
          id,
          name,
          noScreenshot,
          attachPageLink,
        }));
        chrome.tabs.sendMessage(sender.tab.id, { type: 'gplens:quick-search-list', items: list }).catch(() => {});
        respond({ items: list });
      },
      (error) => {
        console.error('Unable to reload G+Lens quick searches:', error);
        respond({ items: [] });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:open-quick-search-editor') {
    if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0) {
      respond({ ok: false });
      return false;
    }
    chrome.tabs.create({ url: chrome.runtime.getURL(QUICK_EDITOR_PATH) }).then(
      () => respond({ ok: true }),
      (error) => {
        console.error('Unable to open quick search settings:', error);
        respond({ ok: false });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:quick-search') {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || sender.frameId !== 0 || typeof msg.quickId !== 'string') {
      respond({ ok: false, error: t('overlayQuickSearchMissing') });
      return false;
    }
    finishQuickSearch(sender.tab, msg, sender).then(
      (result) => respond(result),
      (error) => {
        console.error('Unable to finish G+Lens quick search:', error);
        const needsCapture = typeof msg.direct !== 'boolean' || !msg.direct;
        const key = needsCapture && !msg.scrollDuringSelection ? 'overlayCaptureError' : 'overlayQueryError';
        respond({ ok: false, error: resultError(error, key) });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:selection' && msg.rect && msg.basis) {
    const tab = sender.tab;
    finishSelection(tab, msg).then(
      (result) => respond(result),
      (error) => {
        console.error('Unable to finish G+Lens selection:', error);
        respond({ ok: false, error: t('overlayCaptureError') });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:page-query' && typeof msg.query === 'string') {
    finishPageQuery(sender.tab, msg.query).then(
      (result) => respond(result),
      (error) => {
        console.error('Unable to search the current page with G+Lens:', error);
        respond({ ok: false, error: t('overlayQueryError') });
      },
    );
    return true;
  }

  if (msg.type === 'gplens:cancel') {
    const tabId = sender.tab?.id;
    (async () => {
      if (Number.isInteger(tabId)) await dropOverlay(tabId);
      respond({ ok: true });
    })();
    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  removeFollowupJob(tabId).catch((error) => console.error('Unable to clear G+Lens query state:', error));
  removeAiJob(tabId).catch((error) => console.error('Unable to clear G+Lens AI Mode query state:', error));
  dropOverlay(tabId).catch((error) => console.error('Unable to clear G+Lens overlay state:', error));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  handleFollowupResult(tabId, changeInfo.url || tab.url).catch((error) => {
    console.error('Unable to add the page query to Google Lens results:', error);
  });
});

chrome.windows.onRemoved.addListener((windowId) => {
  withPopupStateLock(async () => {
    try {
      const stored = await chrome.storage.session.get([PENDING_KEY, POPUP_KEY]);
      const popup = stored[POPUP_KEY];
      if (popup?.windowId !== windowId) return false;
      const keys = [POPUP_KEY];
      const pending = stored[PENDING_KEY];
      const pendingMatchesPopup = popup.requestId
        ? pending?.requestId === popup.requestId
        : !pending?.requestId;
      if (!popup.incognito && pendingMatchesPopup) keys.push(PENDING_KEY);
      await chrome.storage.session.remove(keys);
      try {
        await removeAiJobsForWindow(windowId);
      } catch (error) {
        console.error('Unable to clear closed G+Lens AI Mode state:', error);
      }
      return true;
    } catch {
      /* session storage resets when the worker restarts */
      return false;
    }
  }).then(async (isPopup) => {
    if (!isPopup) return;
    let closeOverlays = true;
    try {
      closeOverlays = await shouldCloseOverlays();
    } catch (error) {
      console.error('Unable to read overlay close setting:', error);
    }
    if (!closeOverlays) return;
    await closeAllOverlays().catch((error) => console.error('Unable to close G+Lens overlays:', error));
  }).catch((error) => console.error('Unable to clear closed G+Lens popup state:', error));
});

async function shouldCloseOverlays() {
  const settings = await readSettings();
  return settings.closeOverlayWithPopup;
}

function isScriptable(url) {
  return typeof url === 'string' && /^(https?|file):/i.test(url);
}

async function hasOverlay(tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (id) => Boolean(document.getElementById(id)),
      args: [HOST_ID],
    });
    return Boolean(result?.result);
  } catch {
    return true;
  }
}

async function captureShot(tab) {
  try {
    return await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } catch (error) {
    console.error('Unable to capture the visible tab:', error);
    return null;
  }
}

async function readOverlays() {
  const stored = await chrome.storage.session.get([OVERLAYS_KEY, LEGACY_SHOTS_KEY]);
  const value = stored[OVERLAYS_KEY];
  if (value && typeof value === 'object') return value;

  const legacy = stored[LEGACY_SHOTS_KEY];
  if (legacy && typeof legacy === 'object') {
    await chrome.storage.session.set({ [OVERLAYS_KEY]: legacy });
    await chrome.storage.session.remove(LEGACY_SHOTS_KEY);
    return legacy;
  }
  return {};
}

async function saveOverlay(tabId, shot) {
  if (!Number.isInteger(tabId)) return;
  const overlays = await readOverlays();
  overlays[tabId] = { at: Date.now(), ...(shot ? { shot } : {}) };
  await chrome.storage.session.set({ [OVERLAYS_KEY]: overlays });
}

async function readShot(tabId) {
  if (!Number.isInteger(tabId)) return null;
  const overlays = await readOverlays();
  return overlays[tabId]?.shot || null;
}

async function dropOverlay(tabId) {
  if (!Number.isInteger(tabId)) return;
  const overlays = await readOverlays();
  if (overlays[tabId]) {
    delete overlays[tabId];
    if (Object.keys(overlays).length) {
      await chrome.storage.session.set({ [OVERLAYS_KEY]: overlays });
    } else {
      await chrome.storage.session.remove(OVERLAYS_KEY);
    }
  }
}

async function readFollowupJobs() {
  const stored = await chrome.storage.session.get(FOLLOWUP_KEY);
  const jobs = stored[FOLLOWUP_KEY];
  return jobs && typeof jobs === 'object' ? jobs : {};
}

async function saveFollowupJob(tabId, query) {
  if (!Number.isInteger(tabId)) return;
  const jobs = await readFollowupJobs();
  const value = typeof query === 'string' ? query.trim() : '';
  if (value) {
    jobs[tabId] = {
      query: value,
      requestId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      expiresAt: Date.now() + FOLLOWUP_JOB_TIMEOUT,
    };
  } else {
    delete jobs[tabId];
  }
  if (Object.keys(jobs).length) {
    await chrome.storage.session.set({ [FOLLOWUP_KEY]: jobs });
  } else {
    await chrome.storage.session.remove(FOLLOWUP_KEY);
  }
}

async function removeFollowupJob(tabId) {
  if (!Number.isInteger(tabId)) return;
  const jobs = await readFollowupJobs();
  if (!jobs[tabId]) return;
  delete jobs[tabId];
  if (Object.keys(jobs).length) {
    await chrome.storage.session.set({ [FOLLOWUP_KEY]: jobs });
  } else {
    await chrome.storage.session.remove(FOLLOWUP_KEY);
  }
}

async function takeFollowupJob(tabId) {
  const jobs = await readFollowupJobs();
  const job = jobs[tabId];
  if (!job) return null;
  delete jobs[tabId];
  if (Object.keys(jobs).length) {
    await chrome.storage.session.set({ [FOLLOWUP_KEY]: jobs });
  } else {
    await chrome.storage.session.remove(FOLLOWUP_KEY);
  }
  return job.expiresAt > Date.now() ? job : null;
}

async function startFreeze(tab) {
  if (!tab || tab.id == null || !isScriptable(tab.url)) return;
  if (await hasOverlay(tab.id)) return;

  const settings = await readSettings();
  if (settings.searchInIncognito && !(await isIncognitoAccessAllowed())) {
    await guideIncognitoAccess();
    return;
  }
  const shot = settings.scrollDuringSelection ? null : await captureShot(tab);
  if (!settings.scrollDuringSelection && !shot) return;

  await saveOverlay(tab.id, shot);

  const quickSearches = (await readQuickSearches(chrome.i18n.getUILanguage())).map(
    ({ id, name, noScreenshot, attachPageLink }) => ({ id, name, noScreenshot, attachPageLink }),
  );

  const init = {
    shot,
    scrollDuringSelection: settings.scrollDuringSelection,
    enablePdfScrollMode: settings.scrollDuringSelection && isPdfUrl(tab.url),
    quickSearches,
    quickSearchKey: QUICK_SEARCH_KEY,
    messages: {
      close: t('overlayClose'),
      captureError: t('overlayCaptureError'),
      askPage: t('overlayAskPage'),
      queryError: t('overlayQueryError'),
      pdfScroll: t('overlayPdfScroll'),
      resumeSelection: t('overlayResumeSelection'),
      quickEditor: t('overlayQuickSearchEditor'),
      quickCancel: t('overlayQuickSearchCancel'),
      quickMissing: t('overlayQuickSearchMissing'),
      quickBusy: t('overlayQuickSearchBusy'),
      quickEnter: t('overlayQuickSearchEnterHint'),
    },
  };

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (cfg) => {
        globalThis.__GPLENS_INIT__ = cfg;
      },
      args: [init],
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/overlay.js'],
    });
  } catch (error) {
    console.error('Unable to inject G+Lens overlay into tab:', tab.id, error);
    await dropOverlay(tab.id);
  }
}

async function closeOverlay(tabId) {
  let delivered = false;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'gplens:close' });
    delivered = true;
  } catch {
    delivered = false;
  }

  if (!delivered) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (id) => {
          const host = document.getElementById(id);
          if (host) host.remove();
        },
        args: [HOST_ID],
      });
    } catch {
      /* the tab is gone or not scriptable */
    }
  }

  await dropOverlay(tabId);
}

async function closeAllOverlays() {
  const overlays = await readOverlays();
  const tabIds = Object.keys(overlays)
    .map((key) => Number(key))
    .filter((id) => Number.isInteger(id));
  await Promise.all(tabIds.map((tabId) => closeOverlay(tabId)));
}

async function finishSelection(tab, selection) {
  const tabId = tab?.id;
  if (!Number.isInteger(tabId)) throw new Error('Selection came from an invalid tab');
  const source = selection.scrollDuringSelection
    ? await captureCurrentView(tab)
    : (await readShot(tabId)) || (await captureShot(tab));
  if (!source) throw new Error('Screenshot capture returned no image');
  const dataUrl = await cropShot(source, selection.rect, selection.basis.w, selection.basis.h);
  if (!dataUrl) throw new Error('Unable to crop selected area');
  const opened = await openViewer(dataUrl);
  return opened
    ? { ok: true }
    : { ok: false, error: t('overlayIncognitoUnavailable') };
}

async function finishQuickSearch(tab, msg, sender) {
  const tabId = tab?.id;
  if (!Number.isInteger(tabId)) throw new Error('Quick search came from an invalid tab');
  const item = (await readQuickSearches(chrome.i18n.getUILanguage())).find(
    (entry) => entry.id === msg.quickId,
  );
  if (!item) return { ok: false, error: t('overlayQuickSearchMissing') };

  const pageUrl = tab.url || sender?.url || '';
  const prompt = buildQuickPrompt(item, pageUrl);
  if (!prompt) return { ok: false, error: t('overlayQuickSearchMissing') };

  const fullPage = msg.fullPage === true;
  if (item.noScreenshot) {
    // Enter: full page only applies to screenshot quick searches. A stale armed
    // state must not silently turn into a text-only request.
    if (fullPage) return { ok: false, error: t('overlayQuickSearchMissing') };
    const opened = await openAiQueryPopup(null, prompt);
    return opened
      ? { ok: true }
      : { ok: false, error: t('overlayQueryError') };
  }

  if (fullPage) {
    let dataUrl = null;
    try {
      dataUrl = await captureCurrentView(tab);
    } catch (error) {
      console.error('Unable to capture the G+Lens quick search page:', error);
      return { ok: false, error: t('overlayCaptureError') };
    }
    const opened = await openAiQueryPopup(dataUrl, prompt);
    return opened
      ? { ok: true }
      : { ok: false, error: t('overlayQueryError') };
  }

  const rect = msg.rect;
  const basis = msg.basis;
  const validRect =
    rect && typeof rect === 'object' &&
    ['x', 'y', 'w', 'h'].every((key) => Number.isFinite(rect[key]));
  const validBasis = basis && Number.isFinite(basis.w) && Number.isFinite(basis.h);
  if (!validRect || !validBasis) {
    return { ok: false, error: t('overlayCaptureError') };
  }

  let dataUrl = null;
  try {
    const source = msg.scrollDuringSelection
      ? await captureCurrentView(tab)
      : (await readShot(tabId)) || (await captureShot(tab));
    if (!source) throw new Error('Screenshot capture returned no image');
    dataUrl = await cropShot(source, rect, basis.w, basis.h);
    if (!dataUrl) throw new Error('Unable to crop the quick search area');
  } catch (error) {
    console.error('Unable to capture the G+Lens quick search area:', error);
    return { ok: false, error: t('overlayCaptureError') };
  }
  const opened = await openAiQueryPopup(dataUrl, prompt);
  return opened
    ? { ok: true }
    : { ok: false, error: t('overlayQueryError') };
}

async function finishPageQuery(tab, rawQuery) {
  if (!Number.isInteger(tab?.id)) throw new Error('Page query came from an invalid tab');
  const query = rawQuery.trim();
  if (!query) return { ok: false, error: t('overlayQueryError') };
  const settings = await readSettings();
  const screenshot = await captureCurrentView(tab);
  if (settings.pageQueryMode === 'ai-mode') {
    const opened = await openAiQueryPopup(screenshot, query);
    return opened
      ? { ok: true }
      : { ok: false, error: t('overlayQueryError') };
  }
  const opened = await openViewer(screenshot, query);
  return opened
    ? { ok: true }
    : { ok: false, error: t('overlayIncognitoUnavailable') };
}

async function captureCurrentView(tab) {
  const response = await chrome.tabs.sendMessage(tab.id, { type: 'gplens:capture-hide' });
  if (!response?.ok) throw new Error('Overlay did not confirm that it was hidden');

  try {
    const shot = await captureShot(tab);
    if (!shot) throw new Error('Screenshot capture returned no image');
    return shot;
  } finally {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'gplens:capture-show' });
    } catch (error) {
      console.error('Unable to restore G+Lens overlay after capture:', error);
    }
  }
}

async function searchImage(tab, info) {
  if (!info.srcUrl || (info.frameId ?? 0) !== 0) {
    await startFreeze(tab);
    return;
  }

  const shot = await captureShot(tab);
  if (!shot) return;

  const [measured] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const descriptors = Array.from(document.images).map((node) => {
        const box = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          src: node.src,
          currentSrc: node.currentSrc,
          naturalWidth: node.naturalWidth,
          left: box.left,
          top: box.top,
          width: box.width,
          height: box.height,
          visible:
            style.visibility !== 'hidden' &&
            style.display !== 'none' &&
            Number(style.opacity) > 0,
        };
      });
      return { descriptors, vw: window.innerWidth, vh: window.innerHeight };
    },
  });

  const rect = pickLargestImage(
    measured?.result?.descriptors,
    info.srcUrl,
    measured?.result?.vw ?? 0,
    measured?.result?.vh ?? 0,
  );
  if (!rect || rect.w < MIN_SELECTION || rect.h < MIN_SELECTION) {
    await startFreeze(tab);
    return;
  }

  const dataUrl = await cropShot(shot, rect, measured.result.vw, measured.result.vh);
  if (!dataUrl) {
    await startFreeze(tab);
    return;
  }
  await openViewer(dataUrl);
}

async function cropShot(shot, rect, basisW, basisH) {
  const bitmap = await decode(shot);
  if (!bitmap) return null;
  try {
    const crop = computeCrop(
      { rect, basisW, basisH },
      { naturalWidth: bitmap.width, naturalHeight: bitmap.height },
    );
    if (!crop || crop.w < 1 || crop.h < 1) return null;
    const canvas = new OffscreenCanvas(crop.w, crop.h);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bitmap, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return await blobToDataUrl(blob);
  } finally {
    bitmap.close?.();
  }
}

async function decode(source) {
  try {
    const response = await fetch(source);
    const blob = await response.blob();
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}

function isGoogleSearchPage(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' &&
      (parsed.hostname === 'lens.google.com' || parsed.hostname === 'www.google.com');
  } catch {
    return false;
  }
}

function waitForGoogleSearchPage(tabId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, tab) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      if (error) reject(error);
      else resolve(tab);
    };
    const inspect = (tab) => {
      if (tab.status !== 'complete') return;
      if (isGoogleSearchPage(tab.url)) {
        finish(null, tab);
      } else if (tab.url && tab.url !== 'about:blank' && tab.url !== 'chrome://newtab/') {
        finish(new Error(`Search window navigated to an unexpected page: ${tab.url}`));
      }
    };
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') inspect(tab);
    };
    const timer = setTimeout(
      () => finish(new Error('Timed out waiting for Google Lens to load')),
      LENS_PAGE_TIMEOUT,
    );

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then(inspect, (error) => finish(error));
  });
}

function buildFollowupConfig(job, mode) {
  return {
    query: job.query,
    requestId: job.requestId,
    allowSearch: mode === 'search',
    fallbackMessage: t('lensQueryFallback'),
    submitFallbackMessage: t('lensQuerySubmitFallback'),
    dismissLabel: t('lensQueryDismiss'),
  };
}

async function claimFollowupJob(tabId, url, callback) {
  if (followupClaims.has(tabId)) return null;
  const mode = googleFollowupMode(url);
  if (!mode) return null;
  followupClaims.add(tabId);
  try {
    const job = await takeFollowupJob(tabId);
    if (!job) return null;
    return await callback(buildFollowupConfig(job, mode));
  } finally {
    followupClaims.delete(tabId);
  }
}

function buildAiConfig(job) {
  return {
    mode: 'ai',
    query: job.query,
    dataUrl: job.dataUrl || null,
    hasScreenshot: Boolean(job.dataUrl),
    requestId: job.requestId,
    submitted: Boolean(job.submitted),
    fileName: AI_QUERY_FILE_NAME,
    composerTimeoutMs: AI_COMPOSER_TIMEOUT,
    pasteTimeoutMs: AI_PASTE_TIMEOUT,
    typeSettleMs: AI_TYPE_SETTLE,
    submitTimeoutMs: AI_SUBMIT_TIMEOUT,
  };
}

async function withAiJobLock(callback) {
  const previous = aiJobQueue;
  let release;
  aiJobQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await callback();
  } finally {
    release();
  }
}

async function readAiJobs() {
  const stored = await chrome.storage.session.get(AI_KEY);
  const jobs = stored[AI_KEY];
  return jobs && typeof jobs === 'object' ? { ...jobs } : {};
}

async function saveAiJob(tabId, job) {
  if (!Number.isInteger(tabId)) return;
  await withAiJobLock(async () => {
    const jobs = await readAiJobs();
    jobs[tabId] = job;
    await chrome.storage.session.set({ [AI_KEY]: jobs });
  });
}

async function writeAiJobs(jobs) {
  if (Object.keys(jobs).length) {
    await chrome.storage.session.set({ [AI_KEY]: jobs });
  } else {
    await chrome.storage.session.remove(AI_KEY);
  }
}

async function peekAiJob(tabId) {
  if (!Number.isInteger(tabId)) return null;
  const job = (await readAiJobs())[tabId];
  if (!job) return null;
  if (!(job.expiresAt > Date.now())) {
    await removeAiJob(tabId);
    return null;
  }
  return job;
}

async function removeAiJob(tabId) {
  if (!Number.isInteger(tabId)) return false;
  return withAiJobLock(async () => {
    const jobs = await readAiJobs();
    if (!jobs[tabId]) return false;
    delete jobs[tabId];
    await writeAiJobs(jobs);
    return true;
  });
}

async function removeAiJobIfMatches(tabId, requestId) {
  if (!Number.isInteger(tabId) || typeof requestId !== 'string') return false;
  return withAiJobLock(async () => {
    const jobs = await readAiJobs();
    if (!jobs[tabId] || jobs[tabId].requestId !== requestId) return false;
    delete jobs[tabId];
    await writeAiJobs(jobs);
    return true;
  });
}

async function removeAiJobsForWindow(windowId) {
  if (!Number.isInteger(windowId)) return 0;
  return withAiJobLock(async () => {
    const jobs = await readAiJobs();
    let removed = 0;
    for (const [key, job] of Object.entries(jobs)) {
      if (job?.windowId !== windowId) continue;
      delete jobs[key];
      removed += 1;
    }
    if (removed) await writeAiJobs(jobs);
    return removed;
  });
}

async function takeAiJob(tabId, requestId) {
  if (!Number.isInteger(tabId) || typeof requestId !== 'string') return null;
  return withAiJobLock(async () => {
    const jobs = await readAiJobs();
    const job = jobs[tabId];
    if (!job || job.requestId !== requestId) return null;
    delete jobs[tabId];
    await writeAiJobs(jobs);
    return job.expiresAt > Date.now() ? job : null;
  });
}

// AI Mode renders the composer in a fresh document on every URL it moves through
// (/ai → /search?udm=50&aep=…&sei=… → the result page). Every one of those documents used to
// paste the same screenshot, and Google rejects the duplicates ("部分檔案無法上傳，因為一次只能上傳 10 個附件").
// Only the first document per request may paste; later documents only type and submit.
async function claimAiPaste(tabId, requestId) {
  if (!Number.isInteger(tabId) || typeof requestId !== 'string') return 'missing';
  return withAiJobLock(async () => {
    const jobs = await readAiJobs();
    const job = jobs[tabId];
    if (!job || job.requestId !== requestId) return 'missing';
    if (job.submitted) return 'already';
    const used = Number(job.pastes) || 0;
    if (used >= AI_MAX_PASTES) return 'already';
    jobs[tabId] = { ...job, pastes: used + 1 };
    await writeAiJobs(jobs);
    return 'granted';
  });
}

// Records that the question was sent. AI Mode then opens a NEW document for the result page;
// that document must not paste the screenshot or type the question again. A fresh user request
// replaces the whole job, so "submitted" never leaks into the next question.
async function markAiJobSubmitted(tabId, requestId) {
  if (!Number.isInteger(tabId) || typeof requestId !== 'string') return false;
  return withAiJobLock(async () => {
    const jobs = await readAiJobs();
    const job = jobs[tabId];
    if (!job || job.requestId !== requestId) return false;
    if (job.submitted) return false;
    jobs[tabId] = { ...job, submitted: true, submittedAt: Date.now() };
    await writeAiJobs(jobs);
    return true;
  });
}

async function releaseAiPaste(tabId, requestId) {
  if (!Number.isInteger(tabId) || typeof requestId !== 'string') return false;
  return withAiJobLock(async () => {
    const jobs = await readAiJobs();
    const job = jobs[tabId];
    if (!job || job.requestId !== requestId) return false;
    const used = Number(job.pastes) || 0;
    if (used <= 0) return false;
    jobs[tabId] = { ...job, pastes: used - 1 };
    await writeAiJobs(jobs);
    return true;
  });
}

async function fallbackAiToLens(tabId, requestId, reason) {
  const job = await takeAiJob(tabId, requestId);
  if (!job) return false;
  if (!job.dataUrl) {
    // Text-only quick searches have no screenshot to hand over to Lens. Keep the
    // AI Mode popup open for the user to finish manually; do not open a viewer.
    console.warn(`Google AI Mode failed (${reason}) for a no-screenshot quick search; nothing to fall back to.`);
    return true;
  }
  const settings = await readSettings();
  const popup = (await chrome.storage.session.get(POPUP_KEY))[POPUP_KEY];
  console.warn(`Google AI Mode failed (${reason}); falling back to Google Lens.`);
  let opened = false;
  try {
    opened = await openViewer(job.dataUrl, job.query);
  } catch (error) {
    console.error('Unable to open the Google Lens fallback window:', error);
  }
  if (opened && settings.searchInIncognito && Number.isInteger(job.windowId) &&
      popup?.windowId === job.windowId && popup?.incognito !== true) {
    try {
      await chrome.windows.remove(job.windowId);
    } catch (error) {
      console.warn('Unable to close the failed AI Mode window after opening incognito Lens:', error);
    }
  }
  return true;
}

async function handleFollowupReady(tabId, url) {
  const aiJob = await peekAiJob(tabId);
  if (aiJob) {
    if (isGoogleAiModePage(url)) return { config: buildAiConfig(aiJob) };
    await fallbackAiToLens(tabId, aiJob.requestId, 'unexpected-page');
    return { config: null };
  }
  const config = await claimFollowupJob(tabId, url, (value) => value);
  return { config };
}

async function handleFollowupResult(tabId, url) {
  const aiJob = await peekAiJob(tabId);
  if (aiJob) {
    if (isGoogleAiModePage(url)) return;
    if (url && !/^(about:blank|chrome:\/\/newtab\/?)/.test(url)) {
      await fallbackAiToLens(tabId, aiJob.requestId, 'unexpected-page');
    }
    return;
  }
  await claimFollowupJob(tabId, url, async (config) => {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (value) => { globalThis.__GPLENS_PAGE_QUERY__ = value; },
      args: [config],
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/lens-query.js'],
    });
  });
}

async function openAiQueryPopup(dataUrl, query) {
  if (typeof query !== 'string' || !query.trim()) return false;
  const screenshot = typeof dataUrl === 'string' && dataUrl ? dataUrl : null;
  return withPopupStateLock(async () => {
    const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const lang = normalizeLang(chrome.i18n.getUILanguage());
    const targetUrl = new URL(AI_MODE_PATH);
    targetUrl.searchParams.set('hl', lang);

    let windowId = null;
    let tabId = null;
    let reused = false;
    try {
      const stored = await chrome.storage.session.get(POPUP_KEY);
      const existing = stored[POPUP_KEY];
      if (existing?.windowId != null) {
        const current = await chrome.windows.get(existing.windowId);
        if (!current.incognito) {
          const tabs = await chrome.tabs.query({ windowId: existing.windowId });
          if (Number.isInteger(tabs[0]?.id)) {
            windowId = existing.windowId;
            tabId = tabs[0].id;
            reused = true;
          }
        }
        // An open AI Mode window that already serves another request replaces its job below;
        // clear the old one first so no stale job can be claimed later.
        if (reused) await removeAiJobsForWindow(windowId);
      }
    } catch (error) {
      console.warn('Unable to reuse the existing G+Lens window for AI Mode:', error);
    }

    if (!reused) {
      let focused = null;
      try {
        focused = await chrome.windows.getLastFocused();
      } catch (error) {
        console.error('Unable to read focused window bounds:', error);
      }
      const bounds = computePopupBounds(focused);
      const createData = {
        url: 'about:blank',
        type: 'popup',
        focused: true,
        left: bounds.left,
        top: bounds.top,
        width: bounds.width,
        height: bounds.height,
        incognito: false,
      };
      let win;
      try {
        win = await chrome.windows.create(createData);
      } catch (error) {
        console.warn('Unable to use calculated G+Lens window bounds; using browser placement:', error);
        const { left, top, ...browserPlacedData } = createData;
        try {
          win = await chrome.windows.create(browserPlacedData);
        } catch (createError) {
          console.error('Unable to create the Google AI Mode window:', createError);
          return false;
        }
      }
      if (!Number.isInteger(win?.id)) {
        console.error('Browser did not create the Google AI Mode window');
        return false;
      }
      windowId = win.id;
      try {
        const [tab] = await chrome.tabs.query({ windowId });
        tabId = tab?.id;
      } catch (error) {
        console.error('Unable to find the Google AI Mode tab:', error);
      }
      if (!Number.isInteger(tabId)) {
        await chrome.windows.remove(windowId).catch(() => {});
        return false;
      }
    }

    try {
      await saveAiJob(tabId, {
        requestId,
        query,
        dataUrl: screenshot,
        hasScreenshot: Boolean(screenshot),
        lang,
        windowId,
        createdAt: Date.now(),
        expiresAt: Date.now() + AI_JOB_TIMEOUT,
      });
      await chrome.tabs.update(tabId, { url: targetUrl.href });
      if (reused) await chrome.windows.update(windowId, { focused: true });
      await chrome.storage.session.set({
        [POPUP_KEY]: { windowId, incognito: false, requestId },
      });
      // The popup may have been showing a Lens viewer a moment ago; that pending
      // request no longer matches the popup, so drop it instead of leaving a stale screenshot.
      await chrome.storage.session.remove(PENDING_KEY);
      return true;
    } catch (error) {
      console.error('Unable to open Google AI Mode for the page query:', error);
      await removeAiJobIfMatches(tabId, requestId).catch(() => {});
      return false;
    }
  });
}

async function closeIncognitoWindow(windowId) {
  if (!Number.isInteger(windowId)) return;
  try {
    await chrome.windows.remove(windowId);
  } catch (error) {
    console.warn('Unable to close the failed incognito Lens window:', error);
  }
  try {
    const stored = await chrome.storage.session.get(POPUP_KEY);
    if (stored[POPUP_KEY]?.windowId === windowId) {
      await chrome.storage.session.remove(POPUP_KEY);
    }
  } catch (error) {
    console.error('Unable to clear failed incognito window state:', error);
  }
}

async function openIncognitoLens(dataUrl, pageQuery = '') {
  if (!(await isIncognitoAccessAllowed())) {
    await guideIncognitoAccess();
    return false;
  }

  const lang = normalizeLang(chrome.i18n.getUILanguage());
  const lensUrl = new URL('https://lens.google.com/');
  lensUrl.searchParams.set('hl', lang);
  const uploadUrl = buildUploadUrl(lang);
  let windowId = null;
  let tabId = null;

  try {
    const stored = await chrome.storage.session.get(POPUP_KEY);
    const existing = stored[POPUP_KEY];
    if (existing?.windowId != null) {
      const current = await chrome.windows.get(existing.windowId);
      if (current.incognito) {
        const [tab] = await chrome.tabs.query({ windowId: existing.windowId });
        if (Number.isInteger(tab?.id)) {
          windowId = existing.windowId;
          tabId = tab.id;
          await chrome.tabs.update(tabId, { url: 'about:blank' });
          await chrome.windows.update(windowId, { focused: true });
        }
      }
    }
  } catch (error) {
    console.warn('Unable to reuse the existing G+Lens incognito window:', error);
    const failedWindowId = windowId;
    windowId = null;
    tabId = null;
    await closeIncognitoWindow(failedWindowId);
  }

  if (!Number.isInteger(windowId)) {
    let focused = null;
    try {
      focused = await chrome.windows.getLastFocused();
    } catch (error) {
      console.error('Unable to read focused window bounds:', error);
    }
    const bounds = computePopupBounds(focused);
    const createData = {
      url: 'about:blank',
      type: 'popup',
      focused: true,
      width: bounds.width,
      height: bounds.height,
      incognito: true,
    };

    let win;
    try {
      win = await chrome.windows.create({
        ...createData,
        left: bounds.left,
        top: bounds.top,
      });
    } catch (error) {
      console.warn('Unable to use calculated G+Lens window bounds; using browser placement:', error);
      try {
        win = await chrome.windows.create(createData);
      } catch (createError) {
        console.error('Unable to create the incognito Lens window:', createError);
        return false;
      }
    }
    if (!Number.isInteger(win?.id)) {
      console.error('Browser did not create the incognito Lens window');
      return false;
    }

    windowId = win.id;
    try {
      const [tab] = await chrome.tabs.query({ windowId });
      tabId = tab?.id;
    } catch (error) {
      console.error('Unable to find the incognito Lens tab:', error);
    }
  }

  if (!Number.isInteger(tabId)) {
    await closeIncognitoWindow(windowId);
    return false;
  }

  await chrome.storage.session.set({
    [POPUP_KEY]: { windowId, incognito: true },
  });

  try {
    await saveFollowupJob(tabId, pageQuery);
    await chrome.tabs.update(tabId, { url: lensUrl.href });
    await waitForGoogleSearchPage(tabId);
    await chrome.scripting.executeScript({
      target: { tabId },
      func: submitImageForm,
      args: [{ dataUrl, actionUrl: uploadUrl }],
    });
    return true;
  } catch (error) {
    console.error('Unable to submit the selected image to Google Lens in incognito:', error);
    await removeFollowupJob(tabId);
    await closeIncognitoWindow(windowId);
    return false;
  }
}

async function openViewer(dataUrl, pageQuery = '') {
  if (!dataUrl) return false;

  const settings = await readSettings();
  if (settings.searchInIncognito) return openIncognitoLens(dataUrl, pageQuery);

  return withPopupStateLock(async () => {
    const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    await chrome.storage.session.set({
      [PENDING_KEY]: {
        requestId,
        dataUrl,
        lang: normalizeLang(chrome.i18n.getUILanguage()),
        createdAt: Date.now(),
        ...(pageQuery ? { query: pageQuery } : {}),
      },
    });

    const viewerUrl = chrome.runtime.getURL(VIEWER_PATH);
    try {
      const stored = await chrome.storage.session.get(POPUP_KEY);
      const existing = stored[POPUP_KEY];
      if (existing?.windowId != null) {
        const current = await chrome.windows.get(existing.windowId);
        if (!current.incognito) {
          const tabs = await chrome.tabs.query({ windowId: existing.windowId });
          if (tabs.length) {
            await saveFollowupJob(tabs[0].id, pageQuery);
            await chrome.tabs.update(tabs[0].id, { url: `${viewerUrl}?r=${Date.now()}` });
            await chrome.windows.update(existing.windowId, { focused: true });
            await chrome.storage.session.set({
              [POPUP_KEY]: { windowId: existing.windowId, incognito: false, requestId },
            });
            return true;
          }
        }
      }
    } catch (error) {
      console.warn('Unable to reuse the existing G+Lens result window:', error);
    }

    let focused = null;
    try {
      focused = await chrome.windows.getLastFocused();
    } catch (error) {
      console.error('Unable to read focused window bounds:', error);
    }
    const bounds = computePopupBounds(focused);
    const createData = {
      url: viewerUrl,
      type: 'popup',
      focused: true,
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
      incognito: false,
    };
    let win;
    try {
      win = await chrome.windows.create(createData);
    } catch (error) {
      console.warn('Unable to use calculated G+Lens window bounds; using browser placement:', error);
      const { left, top, ...browserPlacedData } = createData;
      win = await chrome.windows.create(browserPlacedData);
    }
    if (!Number.isInteger(win?.id)) throw new Error('Browser did not create the result window');
    const [viewerTab] = await chrome.tabs.query({ windowId: win.id });
    if (!Number.isInteger(viewerTab?.id)) {
      await chrome.windows.remove(win.id).catch(() => {});
      throw new Error('Browser did not create the result tab');
    }
    await saveFollowupJob(viewerTab.id, pageQuery);
    await chrome.storage.session.set({
      [POPUP_KEY]: { windowId: win.id, incognito: false, requestId },
    });
    return true;
  });
}
