import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CDP, browserWsUrl, listTargets, parseArgs, sleep, waitFor } from './lib/cdp.mjs';
import { cleanupTestExtension, prepareTestExtension } from './lib/ext.mjs';
import { getDefaultQuickSearches, normalizeQuickSearches } from '../shared/quick-search.js';

const opts = parseArgs(process.argv.slice(2));
const source = resolve(process.env.GPLENS_EXT || '.');
const fixtureOrigin = new URL(opts.fixture).origin;
const fixtureUrl = `${fixtureOrigin}/fixture.html`;
const aiFixtureHtml = readFileSync(resolve('test/ai-fixture.html'), 'utf8');
const outDir = resolve(opts.outDir || 'test/artifacts');
const profile = mkdtempSync(join(tmpdir(), 'gplens-quick-search-'));
mkdirSync(outDir, { recursive: true });

const RECT = { x: 140, y: 110, w: 380, h: 240 };
const KEY = 'gplens:quickSearches';
const checks = [];
const record = (name, pass, detail = '') => {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const slim = (value) => JSON.stringify(value, (key, item) =>
  key === 'dataUrl' && typeof item === 'string' ? `<dataUrl ${item.length} chars>` : item);

const built = await prepareTestExtension({ source });
{
  let ok = true;
  try {
    readFileSync(join(built.path, 'quick-search', 'quick-search.html'), 'utf8');
  } catch {
    ok = false;
  }
  record('test build includes the quick-search editor files', ok);
}

const browser = spawn(opts.browser, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${opts.port}`,
  '--enable-unsafe-extension-debugging',
  '--force-device-scale-factor=1',
  '--window-size=1280,900',
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

const clients = [];
let browserClient = null;
let worker = null;
let page = null;
let popupClient = null;
let fixtureTabId = null;
let fixtureWindowId = null;
let extensionId = '';
let interceptTimer = null;
let pumping = false;
const attachedPopupTargets = new Set();
const initialTargetIds = new Set();
const handledRequests = new Set();
const scenarioByUrl = { current: 'ok' };

async function attach(target, { ax = false } = {}) {
  const client = await CDP.attach(target.webSocketDebuggerUrl);
  clients.push(client);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  if (ax) {
    await client.send('DOM.enable');
    await client.send('Accessibility.enable');
  }
  return client;
}

function isViewerTarget(target) {
  return target.type === 'page' && target.url.startsWith(`chrome-extension://${extensionId}/viewer/`);
}

async function attachPopupInterception(target) {
  if (!target || attachedPopupTargets.has(target.id)) return;
  attachedPopupTargets.add(target.id);
  const client = await attach(target, { ax: true });
  await client.send('Fetch.enable', {
    patterns: [{ urlPattern: 'https://www.google.com/*', requestStage: 'Request' }],
  });
  popupClient = client;
}

async function pumpInterception() {
  if (pumping) return;
  pumping = true;
  try {
    // Attach to any popup the extension creates (viewer or AI page).
    for (const target of await listTargets(opts.port)) {
      if (target.type !== 'page' || attachedPopupTargets.has(target.id) || initialTargetIds.has(target.id)) continue;
      if (isViewerTarget(target) || /^https:\/\/www\.google\.com\//.test(target.url)) {
        await attachPopupInterception(target);
      }
    }
    const active = popupClient;
    if (active) {
      for (const event of active.events) {
        if (event.method !== 'Fetch.requestPaused') continue;
        const { requestId, request } = event.params;
        if (handledRequests.has(requestId)) continue;
        handledRequests.add(requestId);
        try {
          const parsed = new URL(request.url);
          if (parsed.pathname === '/ai' || parsed.pathname === '/ai/') {
            const scenario = scenarioByUrl.current;
            let html = aiFixtureHtml.replace('__AI_SCENARIO__', scenario);
            let code = 200;
            if (scenario === 'unavailable') {
              html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Google</title></head><body><main id="app"><p>無法使用</p></main></body></html>';
              code = 503;
            }
            await active.send('Fetch.fulfillRequest', {
              requestId,
              responseCode: code,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
              body: Buffer.from(html, 'utf8').toString('base64'),
            });
          } else if (parsed.pathname.startsWith('/sorry') || parsed.pathname.startsWith('/recaptcha')) {
            const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Sorry</title></head><body><p>請證明你不是機器人</p></body></html>';
            await active.send('Fetch.fulfillRequest', {
              requestId,
              responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
              body: Buffer.from(html, 'utf8').toString('base64'),
            });
          } else {
            await active.send('Fetch.continueRequest', { requestId });
          }
        } catch (error) {
          console.error('interception failed', request.url, String(error));
        }
      }
      active.events.length = 0;
    }
  } catch {
    /* targets can disappear while iterating */
  } finally {
    pumping = false;
  }
}

const workerEval = (expression) => worker.evaluate(expression);

async function readSession() {
  return JSON.parse(await workerEval(`(async()=>{
    const stored = await chrome.storage.session.get(['gplens:ai', 'gplens:popup', 'gplens:pending', 'gplens:overlays', 'gplens:followup']);
    return JSON.stringify(stored);
  })()`));
}

async function createReusablePopup() {
  // Like tools/e2e-ai-query.mjs: pre-create a normal popup and register it so the background reuses it.
  // This lets the Fetch interception attach while the popup is still on about:blank.
  const before = new Set((await listTargets(opts.port)).map((target) => target.id));
  const info = JSON.parse(await workerEval(`(async()=>{
    const win = await chrome.windows.create({
      url: 'about:blank', type: 'popup', focused: false, left: 30, top: 30, width: 480, height: 760,
    });
    await chrome.storage.session.set({ 'gplens:popup': { windowId: win.id, incognito: false } });
    return JSON.stringify({ windowId: win.id, tabId: win.tabs?.[0]?.id });
  })()`));
  const target = await waitFor(async () => (await listTargets(opts.port)).find(
    (item) => item.type === 'page' && item.url === 'about:blank' && !before.has(item.id),
  ), { label: 'reusable about:blank popup target' });
  await attachPopupInterception(target);
  if (popupClient !== clients[clients.length - 1]) popupClient = clients[clients.length - 1];
  await sleep(120);
  return info;
}

async function readQuick() {
  return JSON.parse(await workerEval(`(async()=>{
    const stored = await chrome.storage.local.get(${JSON.stringify(KEY)});
    return JSON.stringify(stored[${JSON.stringify(KEY)}] ?? null);
  })()`));
}

async function focusFixture() {
  await workerEval(`(async()=>{
    await chrome.windows.update(${fixtureWindowId}, { focused: true });
    await chrome.tabs.update(${fixtureTabId}, { active: true });
  })()`);
  await sleep(350);
}

async function axNodes(client) {
  return (await client.send('Accessibility.getFullAXTree')).nodes.filter((node) => !node.ignored);
}

async function buttonNames(client) {
  const buttons = (await axNodes(client)).filter((node) => node.role?.value === 'button');
  const positions = [];
  for (const node of buttons) {
    let x = Number.MAX_SAFE_INTEGER;
    try {
      const { model } = await client.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
      x = Math.min(model.border[0], model.border[2], model.border[4], model.border[6]);
    } catch {
      /* nodes without a layout box (e.g. hidden) sort last */
    }
    positions.push({ x, name: node.name?.value || '' });
  }
  return positions.sort((a, b) => a.x - b.x).map((entry) => entry.name);
}

async function waitButtons(client, expected, label) {
  return waitFor(async () => {
    const names = await buttonNames(client);
    return JSON.stringify(names) === JSON.stringify(expected) ? names : null;
  }, { label: label || `buttons ${expected.join(', ')}`, tries: 120, delay: 100 });
}

async function hasAxName(client, name) {
  return (await axNodes(client)).some((node) => node.name?.value === name);
}

async function clickAx(client, name) {
  const node = (await axNodes(client)).find(
    (entry) => entry.role?.value === 'button' && entry.name?.value === name,
  );
  if (!node) throw new Error(`AX button not found: ${name}`);
  const { model } = await client.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
  const x = Math.round((model.border[0] + model.border[2]) / 2);
  const y = Math.round((model.border[1] + model.border[5]) / 2);
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1,
  });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0,
  });
  return { x, y };
}

async function dragRect(client, rect) {
  const x0 = rect.x;
  const y0 = rect.y;
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: x0, y: y0,
  });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: x0, y: y0, button: 'left', clickCount: 1, buttons: 1,
  });
  const steps = 12;
  for (let i = 1; i <= steps; i += 1) {
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(x0 + (rect.w * i) / steps),
      y: Math.round(y0 + (rect.h * i) / steps),
      button: 'left',
      buttons: 1,
    });
  }
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: x0 + rect.w,
    y: y0 + rect.h,
    button: 'left',
    clickCount: 1,
    buttons: 0,
  });
}

async function pressEnter(client) {
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
  });
  await client.send('Input.dispatchKeyEvent', {
    type: 'char', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r',
  });
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
  });
}

async function imageSize(dataUrl) {
  return JSON.parse(await workerEval(`(async()=>{
    const image = await createImageBitmap(await (await fetch(${JSON.stringify(dataUrl)})).blob());
    const size = { width: image.width, height: image.height };
    image.close();
    return JSON.stringify(size);
  })()`));
}

async function injectOverlay() {
  const exists = await page.evaluate(`Boolean(document.getElementById('gplens-overlay-host'))`);
  if (exists) throw new Error('overlay already mounted');
  await workerEval(`(async()=>{
    const raw = (await chrome.storage.local.get('gplens:quickSearches'))['gplens:quickSearches'];
    const list = raw === null || raw === undefined ? null : (globalThis.__GPLENS_TEST_QUICK__ || []);
    return JSON.stringify(list);
  })()`);
  const storedRaw = await readQuick();
  const lang = /^zh/i.test(await workerEval('chrome.i18n.getUILanguage()')) ? 'zh-TW' : 'en';
  const list = storedRaw === null
    ? getDefaultQuickSearches(lang)
    : normalizeQuickSearches(storedRaw, lang);
  await workerEval(`(async()=>{
    const lang = chrome.i18n.getUILanguage();
    const list = ${JSON.stringify(list)};
    const t = (name) => chrome.i18n.getMessage(name) || name;
    const session = (await chrome.storage.session.get('gplens:overlays'))['gplens:overlays'] || {};
    session[${fixtureTabId}] = { at: Date.now() };
    await chrome.storage.session.set({ 'gplens:overlays': session });
    const init = {
      shot: null,
      scrollDuringSelection: true,
      enablePdfScrollMode: false,
      quickSearchKey: 'gplens:quickSearches',
      quickSearches: list.map(({ id, name, noScreenshot, attachPageLink }) => ({ id, name, noScreenshot, attachPageLink })),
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
    await chrome.scripting.executeScript({
      target: { tabId: ${fixtureTabId} },
      func: (cfg) => { globalThis.__GPLENS_INIT__ = cfg; },
      args: [init],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${fixtureTabId} },
      files: ['content/overlay.js'],
    });
  })()`);
  await waitFor(() => page.evaluate(`Boolean(document.getElementById('gplens-overlay-host'))`), { label: 'overlay host' });
}

async function editorTargets() {
  return (await listTargets(opts.port)).filter(
    (target) => target.type === 'page' && target.url.startsWith(`chrome-extension://${extensionId}/quick-search/quick-search.html`),
  );
}

async function closeEditors() {
  await workerEval(`(async()=>{
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if ((tab.url || '').includes('/quick-search/quick-search.html')) await chrome.tabs.remove(tab.id).catch(() => {});
    }
  })()`);
  await waitFor(async () => (await editorTargets()).length === 0, { label: 'editors closed' });
}

async function openEditorFromOptions() {
  const before = new Set((await listTargets(opts.port)).map((target) => target.id));
  await workerEval(`chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') })`);
  const optionsTarget = await waitFor(async () => {
    const target = (await listTargets(opts.port)).find(
      (item) => item.type === 'page' && item.url.startsWith(`chrome-extension://${extensionId}/options/options.html`),
    );
    return target && !before.has(target.id) ? target : null;
  }, { label: 'options target' });
  const optionsClient = await attach(optionsTarget);
  await waitFor(
    () => optionsClient.evaluate(`document.getElementById('edit-quick-search')?.textContent?.length > 0`),
    { label: 'options quick search entry' },
  );
  const entry = JSON.parse(await optionsClient.evaluate(`JSON.stringify({
    button: document.getElementById('edit-quick-search').textContent,
    group: document.getElementById('group-quick-search').textContent,
    hint: document.getElementById('quick-search-hint').textContent,
    buttonAria: document.getElementById('edit-quick-search').getAttribute('aria-label'),
    keyBefore: null,
  })`));
  record(
    'options page has a visible quick-search section and edit button',
    entry.button.length > 0 && entry.group.length > 0 && entry.hint.length > 0,
    JSON.stringify(entry),
  );
  const beforeEditor = new Set((await listTargets(opts.port)).map((target) => target.id));
  await optionsClient.evaluate(`document.getElementById('edit-quick-search').click()`);
  const target = await waitFor(async () => {
    const found = (await editorTargets()).find((item) => !beforeEditor.has(item.id));
    return found || null;
  }, { label: 'editor opened from options' });
  const editor = await attach(target);
  await waitEditorReady(editor);
  record(
    'settings page entry opens the standalone quick-search editor page',
    target.url === `chrome-extension://${extensionId}/quick-search/quick-search.html`,
    target.url,
  );
  await closeEditors();
  await optionsClient.evaluate('window.close()').catch(() => {});
  await workerEval(`(async()=>{
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if ((tab.url || '').includes('/options/options.html')) await chrome.tabs.remove(tab.id).catch(() => {});
    }
  })()`);
  return editor;
}

async function waitEditorReady(editor) {
  await waitFor(
    () => editor.evaluate(`Boolean(document.querySelector('#list .item-row')) && !document.getElementById('add-item').disabled`),
    { label: 'editor list ready', tries: 120, delay: 100 },
  );
}

async function editorList(editor) {
  return JSON.parse(await editor.evaluate(`JSON.stringify({
    names: Array.from(document.querySelectorAll('#list .item-name')).map((node) => node.textContent),
    tags: Array.from(document.querySelectorAll('#list .item-row')).map((row) => row.querySelector('.default-tag')?.textContent || ''),
    ids: Array.from(document.querySelectorAll('#list .item-row')).map((row) => row.dataset.id),
    title: document.getElementById('page-title').textContent,
    documentTitle: document.title,
    restore: document.getElementById('restore-label').textContent,
    status: document.getElementById('page-status').textContent,
  })`));
}

async function editorClick(editor, selector) {
  const ok = await editor.evaluate(`(()=>{ const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return false; node.click(); return true; })()`);
  if (!ok) throw new Error(`editor element missing: ${selector}`);
}

async function clickRowAction(editor, name, action) {
  const ok = await editor.evaluate(`(()=>{
    const rows = Array.from(document.querySelectorAll('#list .item-row'));
    const row = rows.find((item) => item.querySelector('.item-name')?.textContent === ${JSON.stringify(name)});
    if (!row) return false;
    const button = row.querySelector(${JSON.stringify(`[data-action="${action}"]`)});
    if (!button) return false;
    button.click();
    return true;
  })()`);
  if (!ok) throw new Error(`row action ${action} missing for ${name}`);
}

// A real mouse gesture through the browser's input pipeline: the page sees
// pointerdown/move/up with capture, not synthetic DOM events.
async function dragRow(editor, name, targetName, { release = true, steps = 10 } = {}) {
  const handles = JSON.parse(await editor.evaluate(`(()=>{
    const rows = Array.from(document.querySelectorAll('#list .item-row'));
    return JSON.stringify(rows.map((row) => {
      const rect = row.querySelector('.drag-handle').getBoundingClientRect();
      const box = row.getBoundingClientRect();
      return { name: row.querySelector('.item-name').textContent, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, rowY: box.top, rowH: box.height };
    }));
  })()`));
  const from = handles.find((item) => item.name === name);
  const to = handles.find((item) => item.name === targetName);
  if (!from || !to) throw new Error(`drag endpoints missing: ${name} → ${targetName}`);
  // Carry the grabbed row's centre just past the target row's midpoint so the
  // destination slot is unambiguous, then keep moving in small human steps.
  const direction = to.y >= from.y ? 1 : -1;
  const endY = Math.round(to.y + direction * 6);
  const x = Math.round(from.x);
  const y = Math.round(from.y);
  await editor.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await editor.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
  for (let i = 1; i <= steps; i += 1) {
    const stepY = Math.round(y + ((endY - y) * i) / steps);
    await editor.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: stepY, button: 'left', buttons: 1 });
    await sleep(12);
  }
  const during = JSON.parse(await editor.evaluate(`JSON.stringify({
    dragging: Boolean(document.querySelector('#list .is-dragging')),
    sorting: document.getElementById('list').classList.contains('is-sorting'),
    placeholder: Boolean(document.querySelector('#list .drag-placeholder')),
    selection: String(window.getSelection()),
    rowUserSelect: getComputedStyle(document.querySelector('#list .is-dragging')).userSelect,
    nodeUserSelect: getComputedStyle(document.querySelector('#list .is-dragging .item-name')).userSelect,
    cursor: getComputedStyle(document.querySelector('#list .is-dragging')).cursor,
  })`));
  if (release) {
    await editor.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: endY, button: 'left', clickCount: 1, buttons: 0 });
  }
  return during;
}

function dragOrderFor(order, name, targetName) {
  const from = order.indexOf(name);
  const to = order.indexOf(targetName);
  const next = order.slice();
  next.splice(from, 1);
  next.splice(to, 0, name);
  return next;
}

async function editorView(editor) {
  return JSON.parse(await editor.evaluate(`JSON.stringify({
    handled: Array.from(document.querySelectorAll('#list .drag-handle')).map((node) => ({
      label: node.getAttribute('aria-label'), disabled: node.getAttribute('aria-disabled'), tag: node.tagName, text: node.textContent.trim(),
    })),
    oldControls: document.querySelectorAll('#list [data-action="up"], #list [data-action="down"]').length,
    handlesPerRow: Array.from(document.querySelectorAll('#list .item-row')).map((row) => row.querySelectorAll('.drag-handle').length),
    active: document.activeElement?.dataset?.action || '',
    sorting: document.getElementById('list').classList.contains('is-sorting'),
    dragging: Boolean(document.querySelector('#list .is-dragging, #list .is-placeholder')),
    selection: String(window.getSelection()),
  })`));
}

async function setField(editor, selector, value) {
  await editor.evaluate(`(()=>{
    const node = document.querySelector(${JSON.stringify(selector)});
    node.value = ${JSON.stringify(value)};
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function dialogState(editor) {
  return JSON.parse(await editor.evaluate(`JSON.stringify({
    open: !document.getElementById('scrim').hidden,
    mode: document.getElementById('dialog-title').textContent,
    name: document.getElementById('qs-name').value,
    prompt: document.getElementById('qs-prompt').value,
    link: document.getElementById('qs-link').checked,
    noShot: document.getElementById('qs-no-shot').checked,
    nameError: !document.getElementById('name-error').hidden ? document.getElementById('name-error').textContent : '',
    promptError: !document.getElementById('prompt-error').hidden ? document.getElementById('prompt-error').textContent : '',
    dialogError: !document.getElementById('dialog-error').hidden ? document.getElementById('dialog-error').textContent : '',
    active: document.activeElement?.id || '',
    nameInvalid: document.getElementById('qs-name').classList.contains('invalid'),
    promptInvalid: document.getElementById('qs-prompt').classList.contains('invalid'),
    role: document.getElementById('dialog').getAttribute('role'),
    modal: document.getElementById('dialog').getAttribute('aria-modal'),
  })`));
}

async function waitDialogClosed(editor) {
  await waitFor(() => editor.evaluate(`document.getElementById('scrim').hidden`), { label: 'dialog closed' });
}

async function waitStoredNames(expected, label) {
  return waitFor(async () => {
    const stored = await readQuick();
    return Array.isArray(stored) && JSON.stringify(stored.map((item) => item.name)) === JSON.stringify(expected) ? stored : null;
  }, { label: label || `stored order ${expected.join(', ')}`, tries: 120, delay: 100 });
}

async function openEditorViaPencil() {
  const before = new Set((await listTargets(opts.port)).map((target) => target.id));
  await clickAx(page, msg.editor);
  const target = await waitFor(async () => {
    const found = (await editorTargets()).find((item) => !before.has(item.id));
    return found || null;
  }, { label: 'editor opened from overlay pencil' });
  const editor = await attach(target);
  await waitEditorReady(editor);
  return { editor, target };
}

async function closePopup(windowId) {
  await workerEval(`chrome.windows.remove(${windowId})`);
  await waitFor(async () => {
    const session = await readSession();
    return session['gplens:popup'] == null &&
      session['gplens:ai'] == null &&
      session['gplens:pending'] == null &&
      session['gplens:overlays'] == null;
  }, { label: 'popup close cleanup', tries: 120, delay: 100 });
}

async function waitPopupClosed(windowId) {
  return waitFor(async () => {
    try {
      await workerEval(`chrome.windows.get(${windowId})`);
      return false;
    } catch {
      return true;
    }
  }, { label: 'popup window gone', tries: 80, delay: 100 });
}

async function fixtureStats() {
  return JSON.parse(await popupClient.evaluate(`JSON.stringify({
    scenario: window.__aiFixture?.scenario ?? null,
    pasted: window.__aiFixture?.pasted ?? null,
    enterPresses: window.__aiFixture?.enterPresses ?? null,
    buttonClicks: window.__aiFixture?.buttonClicks ?? null,
    submitted: window.__aiFixture?.submitted ?? null,
    composerValue: document.getElementById('composer')?.value ?? null,
    attachmentImgs: document.querySelectorAll('#attachments img').length,
    href: location.href,
  })`));
}

let msg = {};
let editor = null;

try {
  browserClient = await CDP.attach(await browserWsUrl(opts.port));
  clients.push(browserClient);
  for (const target of await listTargets(opts.port)) initialTargetIds.add(target.id);
  const loaded = await browserClient.send('Extensions.loadUnpacked', { path: built.path });
  extensionId = loaded.id;
  await sleep(800);

  await browserClient.send('Target.createTarget', { url: fixtureUrl });
  const pageTarget = await waitFor(async () => (await listTargets(opts.port)).find(
    (target) => target.type === 'page' && target.url.startsWith(fixtureOrigin),
  ), { label: 'fixture target' });
  page = await attach(pageTarget, { ax: true });
  await waitFor(() => page.evaluate(`document.readyState === 'complete'`), { label: 'fixture ready' });
  await sleep(300);

  const swTarget = await waitFor(async () => (await listTargets(opts.port)).find(
    (target) => target.type === 'service_worker' && target.url.includes(extensionId),
  ), { label: 'service worker' });
  worker = await CDP.attach(swTarget.webSocketDebuggerUrl);
  clients.push(worker);
  await worker.send('Runtime.enable');

  fixtureTabId = await waitFor(() => workerEval(`(async()=>{
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => (tab.url || '').startsWith(${JSON.stringify(fixtureOrigin)}))?.id ?? null;
  })()`), { label: 'fixture tab id', tries: 60, delay: 150 });
  fixtureWindowId = await workerEval(`(async()=>{ const tab = await chrome.tabs.get(${fixtureTabId}); return tab.windowId; })()`);
  if (!Number.isInteger(fixtureTabId)) throw new Error('fixture tab id was not found');

  msg = JSON.parse(await workerEval(`JSON.stringify({
    editor: chrome.i18n.getMessage('overlayQuickSearchEditor'),
    cancel: chrome.i18n.getMessage('overlayQuickSearchCancel'),
    close: chrome.i18n.getMessage('overlayClose'),
    askPage: chrome.i18n.getMessage('overlayAskPage'),
    enterHint: chrome.i18n.getMessage('overlayQuickSearchEnterHint'),
    drag: chrome.i18n.getMessage('quickSearchDragAria'),
    editorTitle: chrome.i18n.getMessage('quickSearchTitle'),
    lang: chrome.i18n.getUILanguage(),
  })`));
  const chinese = /^zh/i.test(msg.lang);
  const names = chinese ? ['提取', '翻譯', '總結'] : ['Extract', 'Translate', 'Summarize'];
  const tr = names[1];
  const sum = names[2];
  record('test locale resolves localized labels', Boolean(msg.editor && msg.cancel && msg.close && msg.askPage), JSON.stringify(msg));

  await workerEval(`(async()=>{
    await chrome.storage.local.set({
      'gplens:settings': {
        closeOverlayWithPopup: true,
        scrollDuringSelection: true,
        searchInIncognito: false,
        pageQueryMode: 'ai-mode',
      },
    });
  })()`);
  interceptTimer = setInterval(() => { pumpInterception(); }, 35);
  await focusFixture();

  // ---------- Phase A: overlay toolbar defaults and pencil -> editor ----------
  await injectOverlay();
  const defaultButtons = [msg.editor, ...names, msg.close];
  await waitButtons(page, defaultButtons, 'default overlay buttons');
  const defaultAx = await axNodes(page);
  record(
    'overlay shows the pencil then the three default quick buttons in order, with the original search bar and close button',
    JSON.stringify(await buttonNames(page)) === JSON.stringify(defaultButtons) &&
      defaultAx.some((node) => node.role?.value === 'searchbox' && node.name?.value === msg.askPage),
    JSON.stringify(await buttonNames(page)),
  );

  const openedByPencil = await openEditorViaPencil();
  editor = openedByPencil.editor;
  const initial = await editorList(editor);
  record(
    'pencil opens the standalone editor and it lists the default quick searches with (Default) tags',
    openedByPencil.target.url === `chrome-extension://${extensionId}/quick-search/quick-search.html` &&
      JSON.stringify(initial.names) === JSON.stringify(names) &&
      JSON.stringify(initial.ids) === JSON.stringify(['extract', 'translate', 'summarize']) &&
      initial.tags.every((tag) => tag.length > 0) &&
      initial.restore.length > 0 &&
      initial.title === (chinese ? '快捷搜尋設定' : 'Quick search settings') &&
      initial.title === msg.editorTitle && initial.documentTitle === initial.title,
    slim(initial),
  );
  record('default quick searches are not written to storage before the first edit', (await readQuick()) === null);
  const initialHandles = await editorView(editor);
  const handlePaths = JSON.parse(await editor.evaluate(
    `JSON.stringify(Array.from(document.querySelectorAll('#list .drag-handle'), (handle) => Array.from(handle.querySelectorAll('svg path'), (path) => path.getAttribute('d'))))`,
  ));
  const expectedDefaults = getDefaultQuickSearches(chinese ? 'zh-TW' : 'en');
  record(
    'each default row has one Lucide-style drag handle instead of the two old arrow buttons',
    initialHandles.oldControls === 0 && initialHandles.handlesPerRow.length === 3 &&
      initialHandles.handlesPerRow.every((count) => count === 1) &&
      handlePaths.every((paths) => JSON.stringify(paths) === JSON.stringify(['m7 15 5 5 5-5', 'm7 9 5-5 5 5'])) &&
      initialHandles.handled.every((handle, index) =>
        handle.label === `${msg.drag}：${names[index]}` && handle.text === '' && !handle.disabled &&
        handle.tag === 'BUTTON'),
    JSON.stringify(initialHandles.handled),
  );
  record(
    'default prompts are the new concise translate and summarize texts, while extract is unchanged',
    JSON.stringify(getDefaultQuickSearches('en').map((item) => item.prompt)) === JSON.stringify([
      expectedDefaults[0].prompt,
      'Extract all text from the image and translate it into natural English, preserving the original layout. Wrap any code in Markdown code blocks (```) and translate comments only, keeping the code itself unchanged.',
      'Summarize this webpage',
    ]) && getDefaultQuickSearches('en')[0].prompt.includes('[Output Rules]') &&
      getDefaultQuickSearches('zh-TW')[2].prompt === '總結這個網頁的重點' &&
      getDefaultQuickSearches('zh-TW')[1].prompt.includes('【輸出規範】'),
    JSON.stringify({ en: getDefaultQuickSearches('en').map((item) => item.prompt), zhSummary: getDefaultQuickSearches('zh-TW')[2].prompt }),
  );
  await closeEditors();

  // ---------- Phase B: options entry ----------
  await openEditorFromOptions();

  // ---------- Phase C: editor CRUD, persistence, live overlay sync ----------
  await focusFixture();
  const secondOpen = await openEditorViaPencil();
  editor = secondOpen.editor;
  await sleep(250);

  // Cancel with Escape does not save.
  await clickRowAction(editor, names[0], 'edit');
  await waitFor(() => editor.evaluate(`!document.getElementById('scrim').hidden`), { label: 'edit dialog open' });
  const editInitial = await dialogState(editor);
  await setField(editor, '#qs-name', 'Should Not Save');
  await editor.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await editor.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitDialogClosed(editor);
  record(
    'edit dialog loads the item values; Esc cancels without saving',
    editInitial.open && editInitial.role === 'dialog' && editInitial.modal === 'true' &&
      editInitial.name === names[0] && editInitial.prompt.length > 100 &&
      editInitial.link === false && editInitial.noShot === false &&
      (await readQuick()) === null &&
      JSON.stringify((await editorList(editor)).names) === JSON.stringify(names),
    JSON.stringify({ mode: editInitial.mode, active: editInitial.active }),
  );

  // Scrim click also cancels.
  await clickRowAction(editor, names[0], 'edit');
  await waitFor(() => editor.evaluate(`!document.getElementById('scrim').hidden`), { label: 'edit dialog reopen' });
  await setField(editor, '#qs-prompt', 'scrim cancel');
  await editor.evaluate(`document.getElementById('scrim').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  await waitDialogClosed(editor);
  record('clicking the scrim cancels without saving', (await readQuick()) === null && JSON.stringify((await editorList(editor)).names) === JSON.stringify(names));

  // Validation: empty name, then empty prompt.
  await clickRowAction(editor, names[0], 'edit');
  await waitFor(() => editor.evaluate(`!document.getElementById('scrim').hidden`), { label: 'edit dialog for validation' });
  await setField(editor, '#qs-name', '   ');
  await setField(editor, '#qs-prompt', '');
  await editorClick(editor, '#dialog-done');
  await sleep(120);
  const emptyBoth = await dialogState(editor);
  record(
    'Done with blank fields keeps the dialog open, marks both fields invalid and focuses the name',
    emptyBoth.open && emptyBoth.nameError.length > 0 && emptyBoth.promptError.length > 0 &&
      emptyBoth.active === 'qs-name' && emptyBoth.nameInvalid && emptyBoth.promptInvalid &&
      (await readQuick()) === null,
    JSON.stringify({ nameError: emptyBoth.nameError, promptError: emptyBoth.promptError, active: emptyBoth.active }),
  );
  await setField(editor, '#qs-name', 'Grab');
  await editorClick(editor, '#dialog-done');
  await sleep(120);
  const emptyPrompt = await dialogState(editor);
  record(
    'blank prompt alone is rejected and focuses the prompt field',
    emptyPrompt.open && emptyPrompt.active === 'qs-prompt' && emptyPrompt.promptInvalid &&
      !emptyPrompt.promptError.includes('name') && emptyPrompt.nameError === '' &&
      emptyPrompt.nameError === '' && (await readQuick()) === null,
    JSON.stringify({ promptError: emptyPrompt.promptError, active: emptyPrompt.active }),
  );
  await setField(editor, '#qs-prompt', 'Grab every word.');
  await editorClick(editor, '#dialog-done');
  await waitDialogClosed(editor);
  const afterEdit = await waitStoredNames(['Grab', ...names.slice(1)]);
  record(
    'editing a built-in item keeps its id and builtIn flag, trims values and persists immediately',
    afterEdit[0].id === 'extract' && afterEdit[0].builtIn === true && afterEdit[0].name === 'Grab' &&
      afterEdit[0].prompt === 'Grab every word.' && afterEdit[0].attachPageLink === false && afterEdit[0].noScreenshot === false &&
      afterEdit[1].id === 'translate' && afterEdit[2].id === 'summarize',
    slim(afterEdit),
  );

  // Add new item with attach link only.
  await editorClick(editor, '#add-item');
  await waitFor(() => editor.evaluate(`!document.getElementById('scrim').hidden`), { label: 'add dialog open' });
  const addEmpty = await dialogState(editor);
  record(
    'Add opens a blank dialog with focus on the name field',
    addEmpty.mode !== editInitial.mode && addEmpty.name === '' && addEmpty.prompt === '' &&
      addEmpty.link === false && addEmpty.noShot === false && addEmpty.active === 'qs-name',
    JSON.stringify({ mode: addEmpty.mode, active: addEmpty.active }),
  );
  await editorClick(editor, '#dialog-done');
  await sleep(120);
  const addInvalid = await dialogState(editor);
  record('new item requires both name and prompt', addInvalid.open && addInvalid.nameError.length > 0 && addInvalid.promptError.length > 0 && addInvalid.active === 'qs-name');
  await setField(editor, '#qs-name', 'Link It');
  await setField(editor, '#qs-prompt', 'Describe this page.');
  await editorClick(editor, '#qs-link');
  const addFilled = await dialogState(editor);
  await editorClick(editor, '#dialog-done');
  await waitDialogClosed(editor);
  const afterAdd = await waitStoredNames(['Grab', ...names.slice(1), 'Link It']);
  record(
    'Add appends a custom item with a new qs- id, no builtIn flag and the attach-link option',
    addFilled.link === true && afterAdd[3].id.startsWith('qs-') && afterAdd[3].builtIn === false &&
      afterAdd[3].attachPageLink === true && afterAdd[3].noScreenshot === false &&
      afterAdd[3].prompt === 'Describe this page.' && afterAdd[3].name === 'Link It',
    slim(afterAdd[3]),
  );

  // Add no-screenshot item with attach link too.
  await editorClick(editor, '#add-item');
  await waitFor(() => editor.evaluate(`!document.getElementById('scrim').hidden`), { label: 'second add dialog' });
  await setField(editor, '#qs-name', 'No Shot');
  await setField(editor, '#qs-prompt', 'Answer from the link only.');
  await editorClick(editor, '#qs-link');
  await editorClick(editor, '#qs-no-shot');
  await editorClick(editor, '#dialog-done');
  await waitDialogClosed(editor);
  const afterAdd2 = await waitStoredNames(['Grab', ...names.slice(1), 'Link It', 'No Shot']);
  record(
    'a no-screenshot item stores both options checked',
    afterAdd2[4].noScreenshot === true && afterAdd2[4].attachPageLink === true && afterAdd2[4].builtIn === false,
    slim(afterAdd2[4]),
  );

  // Reordering is driven by real mouse gestures on the drag handles.
  // Starting order: [Grab, Translate, Summarize, Link It, No Shot].
  const orderNow = async () => (await readQuick()).map((item) => item.name);
  let expectedOrder = ['Grab', ...names.slice(1), 'Link It', 'No Shot'];
  const firstDrag = await dragRow(editor, 'Grab', sum);
  expectedOrder = dragOrderFor(expectedOrder, 'Grab', sum);
  const storedAfterFirstDrag = await waitStoredNames(expectedOrder, 'drag Grab down two slots');
  const afterFirstDrag = await editorView(editor);
  record(
    'dragging a handle downward moves the row immediately and persists its new position',
    firstDrag.dragging && firstDrag.sorting && firstDrag.placeholder &&
      firstDrag.selection === '' && firstDrag.userSelect === 'none' &&
      JSON.stringify(storedAfterFirstDrag.map((item) => item.name)) === JSON.stringify([names[1], names[2], 'Grab', 'Link It', 'No Shot']) &&
      !afterFirstDrag.dragging && !afterFirstDrag.sorting,
    JSON.stringify({ during: firstDrag, stored: await orderNow() }),
  );
  record(
    'the whole list is non-selectable while sorting and no text stays highlighted after release',
    firstDrag.rowUserSelect === 'none' && firstDrag.nodeUserSelect === 'none' &&
      firstDrag.selection === '' && afterFirstDrag.selection === '',
    JSON.stringify({ during: firstDrag.selection, after: afterFirstDrag.selection }),
  );

  const dragUp = await dragRow(editor, 'Grab', tr);
  expectedOrder = dragOrderFor(expectedOrder, 'Grab', tr);
  await waitStoredNames(expectedOrder, 'drag Grab back to the top');
  record(
    'dragging upward returns the row to the top and restores the starting order',
    dragUp.dragging && dragUp.sorting && dragUp.selection === '' &&
      JSON.stringify(await orderNow()) === JSON.stringify(['Grab', ...names.slice(1), 'Link It', 'No Shot']),
    JSON.stringify(await orderNow()),
  );

  // Move four different rows through intermediate positions, one gesture each.
  for (const [moved, over] of [['No Shot', 'Link It'], ['Link It', sum], ['No Shot', tr], ['Link It', 'No Shot']]) {
    const during = await dragRow(editor, moved, over);
    expectedOrder = dragOrderFor(expectedOrder, moved, over);
    await waitStoredNames(expectedOrder, `drag ${moved} over ${over}`);
    if (!during.dragging || during.selection !== '') throw new Error(`drag did not stay active/clean for ${moved}`);
  }
  record(
    'free drag sorting places rows above or below any neighbour and persists every order',
    JSON.stringify(await orderNow()) === JSON.stringify(['Grab', 'Link It', 'No Shot', names[1], names[2]]) &&
      !(await editorView(editor)).dragging && (await editorView(editor)).selection === '',
    JSON.stringify(await orderNow()),
  );

  // Keyboard fallback on the focused drag handle follows the same save path.
  await editor.evaluate(`document.querySelector('#list [data-action="drag"][data-id="extract"]').focus()`);
  const pressArrow = async (key, code) => {
    await editor.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: code });
    await editor.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: code });
  };
  await pressArrow('ArrowDown', 40);
  const afterKeyDown = await waitStoredNames(['Link It', 'Grab', 'No Shot', names[1], names[2]], 'keyboard move down');
  await pressArrow('ArrowUp', 38);
  const afterKeyUp = await waitStoredNames(['Grab', 'Link It', 'No Shot', names[1], names[2]], 'keyboard move back up');
  const afterKeys = await editorView(editor);
  record(
    'ArrowDown and ArrowUp on a focused drag handle reorder and keep focus on the moved row',
    afterKeyDown.length === 5 && afterKeyUp.length === 5 &&
      afterKeys.active === 'drag' && JSON.stringify(await orderNow()) === JSON.stringify(['Grab', 'Link It', 'No Shot', names[1], names[2]]),
    JSON.stringify({ stored: await orderNow(), active: afterKeys.active }),
  );

  // Remove Translate.
  await clickRowAction(editor, tr, 'remove');
  const afterRemove = await waitStoredNames(['Grab', 'Link It', 'No Shot', sum]);
  record(
    'Remove immediately deletes the row and persists the remaining order',
    afterRemove.length === 4 && !afterRemove.some((item) => item.id === 'translate') &&
      afterRemove.map((item) => item.id)[0] === 'extract' && afterRemove[3].id === 'summarize' && afterRemove[3].builtIn === true,
    slim(afterRemove),
  );

  await waitFor(async () => {
    const stored = await readQuick();
    return JSON.stringify(stored.map((item) => item.name)) === JSON.stringify(['Grab', 'Link It', 'No Shot', sum]);
  });
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'overlay reflects editor live');
  const liveList = await editorList(editor);
  record(
    'overlay buttons update live while the editor is open: rename, reorder and removal appear immediately',
    JSON.stringify(await buttonNames(page)) === JSON.stringify([msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close]) &&
      liveList.tags[0] === liveList.tags[3] && liveList.tags[0].length > 0 &&
      liveList.tags[1] === '' && liveList.tags[2] === '',
    JSON.stringify(liveList.names),
  );

  // Reload keeps the edited list.
  await editor.send('Page.reload');
  await sleep(400);
  await waitEditorReady(editor);
  const reloaded = await editorList(editor);
  record(
    'reloading the editor keeps the edited, reordered and removed state',
    JSON.stringify(reloaded.names) === JSON.stringify(['Grab', 'Link It', 'No Shot', sum]) &&
      JSON.stringify(reloaded.ids) === JSON.stringify([afterRemove[0].id, afterRemove[1].id, afterRemove[2].id, 'summarize']),
    slim(reloaded),
  );

  // ---------- Phase D: screenshot quick search (Extract renamed to Grab) ----------
  await createReusablePopup();
  await focusFixture();
  scenarioByUrl.current = 'ok';
  await clickAx(page, 'Grab');
  await waitFor(async () => {
    const buttons = await buttonNames(page);
    return buttons.includes(msg.cancel) && !buttons.includes('Grab') && !buttons.includes('Link It') && hasAxName(page, 'Grab');
  }, { label: 'Grab armed pill and toolbar swap' });
  record(
    'clicking a screenshot quick search arms it: toolbar hides, name pill and × cancel appear at top-left',
    JSON.stringify(await buttonNames(page)) === JSON.stringify([msg.cancel, msg.close]) && await hasAxName(page, 'Grab'),
    JSON.stringify(await buttonNames(page)),
  );
  await clickAx(page, msg.cancel);
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'cancel restores toolbar');
  record('× cancel returns to the normal toolbar without closing the overlay', await page.evaluate(`Boolean(document.getElementById('gplens-overlay-host'))`));
  const noJobAfterCancel = await readSession();
  record(
    'cancelling the armed state opens no AI job and sends nothing',
    noJobAfterCancel['gplens:ai'] == null && noJobAfterCancel['gplens:pending'] == null,
    JSON.stringify({ ai: noJobAfterCancel['gplens:ai'], pending: noJobAfterCancel['gplens:pending'], popup: noJobAfterCancel['gplens:popup'] }),
  );
  // Reuse the same overlay: arming must clear any prior rect and a new drag searches.
  await clickAx(page, 'Grab');
  await waitFor(async () => (await buttonNames(page)).includes(msg.cancel), { label: 'Grab armed again' });
  await dragRect(page, RECT);
  const grabJob = await waitFor(async () => {
    const session = await readSession();
    const job = Object.values(session['gplens:ai'] || {})[0];
    return job && job.windowId && session['gplens:popup']?.requestId === job.requestId ? { job, session } : null;
  }, { label: 'Grab AI job', tries: 200, delay: 100 });
  const grabSize = await imageSize(grabJob.job.dataUrl);
  record(
    'drag-selecting while armed opens AI Mode with a job for the edited prompt and a cropped data URL',
    grabJob.job.query === 'Grab every word.' && grabJob.job.hasScreenshot === true &&
      grabJob.job.dataUrl.startsWith('data:image/png;base64,') &&
      grabJob.session['gplens:popup'].windowId === grabJob.job.windowId && grabJob.session['gplens:pending'] == null,
    slim({ query: grabJob.job.query, hasScreenshot: grabJob.job.hasScreenshot }),
  );
  record(
    'the quick-search screenshot is the selected rectangle, not the full viewport',
    Math.abs(grabSize.width - RECT.w) <= 1 && Math.abs(grabSize.height - RECT.h) <= 1,
    JSON.stringify({ grabSize, rect: RECT }),
  );
  await waitFor(() => popupClient.evaluate(`window.__aiFixture?.submitted === 'Grab every word.'`), { label: 'Grab submitted in AI fixture', tries: 220, delay: 100 });
  const grabStats = await fixtureStats();
  record(
    'AI fixture receives one screenshot.png and the quick prompt, submits with Enter, and the job is cleared',
    grabStats.pasted?.length === 1 && grabStats.pasted[0].length === 1 && grabStats.pasted[0][0].name === 'screenshot.png' &&
      grabStats.pasted[0][0].type === 'image/png' && grabStats.attachmentImgs === 1 &&
      grabStats.composerValue === 'Grab every word.' && grabStats.submitted === 'Grab every word.' &&
      grabStats.enterPresses === 1 && grabStats.buttonClicks === 0,
    JSON.stringify(grabStats),
  );
  await waitFor(async () => (await readSession())['gplens:ai'] == null, { label: 'Grab job removed after success' });
  const grabPopupWindow = grabJob.job.windowId;
  await closePopup(grabPopupWindow);
  await waitPopupClosed(grabPopupWindow);
  record('closing the AI popup clears job and popup state and closes the overlay per setting', await page.evaluate(`!document.getElementById('gplens-overlay-host')`));

  // ---------- Phase E: screenshot + page link success ----------
  await createReusablePopup();
  await injectOverlay();
  await focusFixture();
  await sleep(250);
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'overlay before Link It');
  await focusFixture();
  scenarioByUrl.current = 'ok';
  await clickAx(page, 'Link It');
  await waitFor(async () => (await buttonNames(page)).includes(msg.cancel), { label: 'Link It armed' });
  await dragRect(page, RECT);
  const expectedLinkShot = `${fixtureUrl}\nDescribe this page.`;
  const linkJob = await waitFor(async () => {
    const session = await readSession();
    const job = Object.values(session['gplens:ai'] || {})[0];
    return job && job.windowId ? { job, session } : null;
  }, { label: 'Link It AI job', tries: 200, delay: 100 });
  const linkSize = await imageSize(linkJob.job.dataUrl);
  await waitFor(() => popupClient.evaluate(`window.__aiFixture?.submitted === ${JSON.stringify(expectedLinkShot)}`), { label: 'Link It submitted', tries: 220, delay: 100 });
  const linkStats = await fixtureStats();
  record(
    'a screenshot quick search with “attach page link” sends page URL + newline + prompt and still pastes the crop',
    linkJob.job.query === expectedLinkShot && Math.abs(linkSize.width - RECT.w) <= 1 && Math.abs(linkSize.height - RECT.h) <= 1 &&
      linkStats.composerValue === expectedLinkShot && linkStats.submitted === expectedLinkShot &&
      linkStats.pasted?.length === 1 && linkStats.pasted[0][0]?.name === 'screenshot.png' && linkStats.attachmentImgs === 1,
    slim({ query: linkJob.job.query, pasted: linkStats.pasted?.length }),
  );
  await waitFor(async () => (await readSession())['gplens:ai'] == null, { label: 'Link It job cleared' });
  const linkPopupWindow = linkJob.job.windowId;
  await closePopup(linkPopupWindow);
  await waitPopupClosed(linkPopupWindow);

  // ---------- Phase F: no-screenshot + page link success ----------
  await createReusablePopup();
  await injectOverlay();
  await focusFixture();
  await sleep(250);
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'overlay before No Shot');
  await focusFixture();
  scenarioByUrl.current = 'ok';
  const expectedNoShot = `${fixtureUrl}\nAnswer from the link only.`;
  await clickAx(page, 'No Shot');
  const noShotJob = await waitFor(async () => {
    const session = await readSession();
    const job = Object.values(session['gplens:ai'] || {})[0];
    return job && job.windowId ? { job, session } : null;
  }, { label: 'No Shot AI job', tries: 200, delay: 100 });
  const noShotButtons = await buttonNames(page);
  const noShotStillArmed = await hasAxName(page, msg.cancel);
  record(
    'clicking a no-screenshot quick search goes straight to AI Mode without arming or storing an image',
    noShotJob.job.query === expectedNoShot && noShotJob.job.dataUrl == null && noShotJob.job.hasScreenshot === false &&
      !noShotStillArmed && !noShotButtons.includes(msg.cancel) &&
      JSON.stringify(noShotButtons) === JSON.stringify([msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close]) &&
      noShotJob.session['gplens:popup']?.windowId === noShotJob.job.windowId,
    slim({ query: noShotJob.job.query, dataUrl: noShotJob.job.dataUrl, hasScreenshot: noShotJob.job.hasScreenshot, buttons: noShotButtons }),
  );
  await waitFor(() => popupClient.evaluate(`window.__aiFixture?.submitted === ${JSON.stringify(expectedNoShot)}`), { label: 'No Shot submitted', tries: 220, delay: 100 });
  const noShotStats = await fixtureStats();
  record(
    'no-screenshot AI flow pastes nothing and submits the page URL followed by the prompt',
    noShotStats.scenario === 'ok' && Array.isArray(noShotStats.pasted) && noShotStats.pasted.length === 0 &&
      noShotStats.attachmentImgs === 0 && noShotStats.composerValue === expectedNoShot &&
      noShotStats.submitted === expectedNoShot && noShotStats.enterPresses === 1 && noShotStats.buttonClicks === 0,
    slim(noShotStats),
  );
  await waitFor(async () => (await readSession())['gplens:ai'] == null, { label: 'No Shot job cleared' });
  const noShotPopupWindow = noShotJob.job.windowId;
  await closePopup(noShotPopupWindow);
  await waitPopupClosed(noShotPopupWindow);

  // ---------- Phase G: no-screenshot failure stays in AI popup, never opens Lens ----------
  await createReusablePopup();
  await injectOverlay();
  await focusFixture();
  await sleep(250);
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'overlay before verify');
  await focusFixture();
  scenarioByUrl.current = 'verify';
  await clickAx(page, 'No Shot');
  const verifyJob = await waitFor(async () => {
    const session = await readSession();
    const job = Object.values(session['gplens:ai'] || {})[0];
    return job && job.query === `${fixtureUrl}\nAnswer from the link only.` ? { job, session } : null;
  }, { label: 'No Shot verify job', tries: 200, delay: 100 });
  const verifyWindow = verifyJob.job.windowId;
  const verifyCleared = await waitFor(async () => {
    const session = await readSession();
    return session['gplens:ai'] == null ? session : null;
  }, { label: 'no-screenshot failure clears job', tries: 200, delay: 100 });
  await sleep(900);
  const viewerTargets = (await listTargets(opts.port)).filter(isViewerTarget);
  const afterVerify = await readSession();
  record(
    'when a no-screenshot quick search hits a verification page it clears the job but keeps the AI popup, with no Lens viewer or pending state',
    verifyCleared['gplens:ai'] == null && afterVerify['gplens:pending'] == null &&
      afterVerify['gplens:popup']?.windowId === verifyWindow && viewerTargets.length === 0 &&
      afterVerify['gplens:overlays'] != null,
    slim({ popup: afterVerify['gplens:popup'], viewerTargets: viewerTargets.map((item) => item.url) }),
  );
  const popupStillAtSorry = await waitFor(async () => {
    const value = await popupClient.evaluate(`location.href`).catch(() => '');
    return /\/sorry/.test(value) ? value : null;
  }, { label: 'AI popup left on verification page', tries: 80, delay: 100 });
  record('the AI popup stays open on the Google page for manual handling after no-screenshot failure', /\/sorry/.test(popupStillAtSorry), popupStillAtSorry);
  await closePopup(verifyWindow);
  await waitPopupClosed(verifyWindow);
  record('closing the failed no-screenshot popup still cleans up and closes the overlay', await page.evaluate(`!document.getElementById('gplens-overlay-host')`));
  scenarioByUrl.current = 'ok';

  // ---------- Phase H: screenshot failure falls back to Lens with the same crop and prompt ----------
  await createReusablePopup();
  await injectOverlay();
  await focusFixture();
  // Overlay messages are broadcast to the tab; give the fixture frame a beat to register its listener.
  await sleep(250);
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'overlay before fallback');
  await focusFixture();
  scenarioByUrl.current = 'nopaste';
  await clickAx(page, 'Link It');
  await waitFor(async () => (await buttonNames(page)).includes(msg.cancel), { label: 'Link It armed for fallback' });
  await dragRect(page, RECT);
  const fallbackJob = await waitFor(async () => {
    const session = await readSession();
    const job = Object.values(session['gplens:ai'] || {})[0];
    return job && job.windowId ? { job, session } : null;
  }, { label: 'fallback AI job', tries: 200, delay: 100 });
  const fallbackWindow = fallbackJob.job.windowId;
  const capturedCrop = fallbackJob.job.dataUrl;
  const fallbackSize = await imageSize(capturedCrop);
  const viewerTarget = await waitFor(async () => (await listTargets(opts.port)).find(isViewerTarget) || null, { label: 'Lens viewer fallback target', tries: 260, delay: 100 });
  const pendingSession = await waitFor(async () => {
    const session = await readSession();
    return session['gplens:ai'] == null && session['gplens:pending']?.dataUrl ? session : null;
  }, { label: 'Lens pending after screenshot fallback', tries: 180, delay: 100 });
  const pending = pendingSession['gplens:pending'];
  const pendingSize = await imageSize(pending.dataUrl);
  const viewerTabId = await workerEval(`(async()=>{
    const tabs = await chrome.tabs.query({ windowId: ${fallbackWindow} });
    return tabs[0]?.id ?? null;
  })()`);
  const followup = pendingSession['gplens:followup']?.[String(viewerTabId)];
  record(
    'when the screenshot AI flow fails, Lens opens in the same popup with the identical cropped image and the same URL + prompt',
    viewerTarget.url.startsWith(`chrome-extension://${extensionId}/viewer/viewer.html`) &&
      pendingSession['gplens:popup']?.windowId === fallbackWindow &&
      pendingSession['gplens:popup']?.requestId === pending.requestId &&
      pending.dataUrl === capturedCrop && pendingSize.width === fallbackSize.width && pendingSize.height === fallbackSize.height &&
      Math.abs(pendingSize.width - RECT.w) <= 1 && Math.abs(pendingSize.height - RECT.h) <= 1 &&
      pending.query === `${fixtureUrl}\nDescribe this page.` && followup?.query === pending.query,
    slim({ pendingQuery: pending.query, size: pendingSize, viewerUrl: viewerTarget.url }),
  );
  await closePopup(fallbackWindow);
  await waitPopupClosed(fallbackWindow);
  record('closing the Lens fallback popup cleans up pending state and the overlay', await page.evaluate(`!document.getElementById('gplens-overlay-host')`));

  // ---------- Phase H2: typing in the normal selection overlay without clicking the search box ----------
  await createReusablePopup();
  await injectOverlay();
  await focusFixture();
  await sleep(250);
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'overlay before direct typing');
  await focusFixture();
  scenarioByUrl.current = 'ok';
  const typedQuery = 'Typed without clicking';
  await page.send('Input.insertText', { text: typedQuery });
  await pressEnter(page);
  const typedJob = await waitFor(async () => {
    const session = await readSession();
    const job = Object.values(session['gplens:ai'] || {})[0];
    return job && job.windowId && job.query === typedQuery && session['gplens:popup']?.requestId === job.requestId
      ? { job, session }
      : null;
  }, { label: 'typed page query AI job', tries: 200, delay: 100 });
  const typedViewport = JSON.parse(await page.evaluate(`JSON.stringify({
    width: innerWidth * devicePixelRatio, height: innerHeight * devicePixelRatio,
  })`));
  const typedSize = await imageSize(typedJob.job.dataUrl);
  record(
    'the normal selection overlay focuses the page search box so typing and Enter submit without a mouse click or Tab',
    typedJob.job.hasScreenshot === true && typedJob.session['gplens:pending'] == null &&
      Math.abs(typedSize.width - typedViewport.width) <= 1 && Math.abs(typedSize.height - typedViewport.height) <= 1,
    JSON.stringify({ query: typedJob.job.query, typedSize, typedViewport }),
  );
  await waitFor(() => popupClient.evaluate(`window.__aiFixture?.submitted === ${JSON.stringify(typedQuery)}`), { label: 'typed query submitted', tries: 220, delay: 100 });
  const typedPopupWindow = typedJob.job.windowId;
  await closePopup(typedPopupWindow);
  await waitPopupClosed(typedPopupWindow);
  record('the typed page query leaves the overlay only through the usual popup close behavior', await page.evaluate(`!document.getElementById('gplens-overlay-host')`));

  // ---------- Phase H3: armed Enter sends the whole visible page to AI Mode ----------
  await createReusablePopup();
  await injectOverlay();
  await focusFixture();
  await sleep(250);
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'overlay before armed Enter');
  await focusFixture();
  const hintBeforeArm = await hasAxName(page, msg.enterHint);
  record(
    'the full-page Enter hint is hidden while the toolbar is in normal selection mode and localized for the UI language',
    !hintBeforeArm && msg.enterHint === (chinese ? 'Enter:整頁' : 'Enter: full page'),
    JSON.stringify({ hint: msg.enterHint, visible: hintBeforeArm }),
  );

  scenarioByUrl.current = 'ok';
  await clickAx(page, 'Link It');
  await waitFor(async () => (await buttonNames(page)).includes(msg.cancel) && await hasAxName(page, msg.enterHint), { label: 'Link It armed with Enter hint' });
  const armedWithHint = await buttonNames(page);
  record(
    'an armed screenshot quick search shows the small Enter hint beside its pill and keeps the AI-only flow',
    JSON.stringify(armedWithHint) === JSON.stringify([msg.cancel, msg.close]) && await hasAxName(page, 'Link It') &&
      await page.evaluate(`Boolean(document.getElementById('gplens-overlay-host'))`),
    JSON.stringify({ buttons: armedWithHint, hint: msg.enterHint }),
  );

  const expectedFullPageLink = `${fixtureUrl}\nDescribe this page.`;
  await pressEnter(page);
  const fullPageJob = await waitFor(async () => {
    const session = await readSession();
    const job = Object.values(session['gplens:ai'] || {})[0];
    return job && job.windowId && job.query === expectedFullPageLink && session['gplens:popup']?.requestId === job.requestId
      ? { job, session }
      : null;
  }, { label: 'armed Enter full-page AI job', tries: 200, delay: 100 });
  const fullViewport = JSON.parse(await page.evaluate(`JSON.stringify({
    width: innerWidth * devicePixelRatio, height: innerHeight * devicePixelRatio,
  })`));
  const fullSize = await imageSize(fullPageJob.job.dataUrl);
  const noViewerDuringFullPage = (await listTargets(opts.port)).filter(isViewerTarget);
  record(
    'pressing Enter while armed captures the entire visible page, sends the prompt to AI Mode without a rectangle or Lens viewer, and puts the page URL on the first line',
    fullPageJob.job.hasScreenshot === true && fullPageJob.job.dataUrl.startsWith('data:image/png;base64,') &&
      fullPageJob.session['gplens:pending'] == null && noViewerDuringFullPage.length === 0 &&
      Math.abs(fullSize.width - fullViewport.width) <= 1 && Math.abs(fullSize.height - fullViewport.height) <= 1 &&
      Math.abs(fullSize.width - RECT.w) > 1 && Math.abs(fullSize.height - RECT.h) > 1 &&
      fullPageJob.job.query.split('\n')[0] === fixtureUrl && fullPageJob.job.query.split('\n').slice(1).join('\n') === 'Describe this page.',
    slim({ query: fullPageJob.job.query, size: fullSize, viewport: fullViewport }),
  );
  await waitFor(() => popupClient.evaluate(`window.__aiFixture?.submitted === ${JSON.stringify(expectedFullPageLink)}`), { label: 'full-page link prompt submitted', tries: 220, delay: 100 });
  const fullStats = await fixtureStats();
  record(
    'the AI fixture receives the full-page PNG once and submits the quick prompt without extra quick-search clicks',
    fullStats.pasted?.length === 1 && fullStats.pasted[0].length === 1 && fullStats.pasted[0][0].name === 'screenshot.png' &&
      fullStats.pasted[0][0].type === 'image/png' && fullStats.attachmentImgs === 1 &&
      fullStats.composerValue === expectedFullPageLink && fullStats.submitted === expectedFullPageLink &&
      fullStats.enterPresses === 1 && fullStats.buttonClicks === 0,
    JSON.stringify(fullStats),
  );
  await waitFor(async () => (await readSession())['gplens:ai'] == null, { label: 'full-page job cleared after success' });
  const fullHref = JSON.parse(await popupClient.evaluate(`JSON.stringify(location.href)`));
  await pressEnter(page);
  await sleep(600);
  const afterRepeat = await readSession();
  const repeatHref = JSON.parse(await popupClient.evaluate(`JSON.stringify(location.href)`));
  record(
    'repeating Enter after the full-page request succeeded does not replace the AI job or reopen a submission',
    afterRepeat['gplens:ai'] == null && repeatHref === fullHref && /\/search\?/.test(repeatHref) &&
      (await fixtureStats()).enterPresses === 1,
    JSON.stringify({ fullHref, repeatHref }),
  );

  const fullPopupWindow = fullPageJob.job.windowId;
  await closePopup(fullPopupWindow);
  await waitPopupClosed(fullPopupWindow);
  record('closing the full-page AI popup clears state and the overlay through the usual close path', await page.evaluate(`!document.getElementById('gplens-overlay-host')`));

  // ---------- Phase H4: armed Enter without a page-link checkbox sends only the prompt ----------
  await createReusablePopup();
  await injectOverlay();
  await focusFixture();
  await sleep(250);
  await waitButtons(page, [msg.editor, 'Grab', 'Link It', 'No Shot', sum, msg.close], 'overlay before plain full-page Enter');
  await focusFixture();
  scenarioByUrl.current = 'ok';
  await clickAx(page, 'Grab');
  await waitFor(async () => (await buttonNames(page)).includes(msg.cancel) && await hasAxName(page, msg.enterHint), { label: 'Grab armed with Enter hint' });
  await pressEnter(page);
  const plainFullJob = await waitFor(async () => {
    const session = await readSession();
    const job = Object.values(session['gplens:ai'] || {})[0];
    return job && job.windowId && job.query === 'Grab every word.' ? { job, session } : null;
  }, { label: 'plain full-page AI job', tries: 200, delay: 100 });
  const plainSize = await imageSize(plainFullJob.job.dataUrl);
  record(
    'Enter on a screenshot quick search without “attach page link” sends only the prompt, with the full visible page',
    plainFullJob.job.query === 'Grab every word.' && plainFullJob.job.hasScreenshot === true &&
      plainFullJob.session['gplens:pending'] == null &&
      Math.abs(plainSize.width - fullViewport.width) <= 1 && Math.abs(plainSize.height - fullViewport.height) <= 1,
    slim({ query: plainFullJob.job.query, size: plainSize }),
  );
  await waitFor(() => popupClient.evaluate(`window.__aiFixture?.submitted === 'Grab every word.'`), { label: 'plain full-page prompt submitted', tries: 220, delay: 100 });
  const plainStats = await fixtureStats();
  record(
    'the no-link full-page request arrives at AI Mode as one screenshot and its prompt',
    plainStats.pasted?.length === 1 && plainStats.pasted[0][0]?.name === 'screenshot.png' &&
      plainStats.attachmentImgs === 1 && plainStats.composerValue === 'Grab every word.' &&
      plainStats.submitted === 'Grab every word.' && plainStats.enterPresses === 1 && plainStats.buttonClicks === 0,
    JSON.stringify(plainStats),
  );
  await waitFor(async () => (await readSession())['gplens:ai'] == null, { label: 'plain full-page job cleared' });
  const plainPopupWindow = plainFullJob.job.windowId;
  await closePopup(plainPopupWindow);
  await waitPopupClosed(plainPopupWindow);

  // ---------- Phase I: restore defaults at the end ----------
  await workerEval(`chrome.tabs.create({ url: chrome.runtime.getURL('quick-search/quick-search.html') })`);
  const restoreTarget = await waitFor(async () => (await editorTargets())[0] || null, { label: 'editor for restore defaults' });
  editor = await attach(restoreTarget);
  await waitEditorReady(editor);
  await editorClick(editor, '#restore-defaults');
  const restored = await waitFor(async () => {
    const stored = await readQuick();
    return Array.isArray(stored) && stored.length === 3 && stored[0].name === names[0] && stored[0].prompt !== 'Grab every word.' ? stored : null;
  }, { label: 'defaults restored in storage', tries: 120, delay: 100 });
  const restoredList = await editorList(editor);
  record(
    'Restore defaults overwrites the saved list with the three localized built-ins in original order and flags',
    JSON.stringify(restored.map((item) => item.id)) === JSON.stringify(['extract', 'translate', 'summarize']) &&
      JSON.stringify(restoredList.names) === JSON.stringify(names) &&
      restored.every((item) => item.builtIn === true && item.prompt.length > 20) &&
      JSON.stringify(restored.map((item) => item.noScreenshot)) === JSON.stringify([false, false, true]) &&
      JSON.stringify(restored.map((item) => item.attachPageLink)) === JSON.stringify([false, false, true]) &&
      restoredList.tags.every((tag) => tag.length > 0),
    slim({ names: restoredList.names, flags: restored.map(({ noScreenshot, attachPageLink }) => ({ noScreenshot, attachPageLink })) }),
  );

  const settingsStillThere = JSON.parse(await workerEval(`(async()=>{
    const stored = await chrome.storage.local.get('gplens:settings');
    return JSON.stringify(stored['gplens:settings'] ?? null);
  })()`));
  record('quick-search writes leave the existing gplens:settings object untouched', settingsStillThere?.pageQueryMode === 'ai-mode' && settingsStillThere?.closeOverlayWithPopup === true);

  const failed = checks.filter((check) => !check.pass);
  const summary = { checks, failed: failed.length, verdict: failed.length ? 'FAIL' : 'PASS' };
  writeFileSync(join(outDir, 'quick-search.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ failed: failed.length, verdict: summary.verdict }, null, 2));
  if (failed.length) process.exitCode = 1;
} catch (error) {
  console.error('FAILED', String(error));
  if (popupClient) {
    try {
      console.error('popup href:', await popupClient.evaluate('location.href'));
      console.error('popup fixture:', await popupClient.evaluate(`JSON.stringify({
        stats: window.__aiFixture ? { pasted: window.__aiFixture.pasted.length, submitted: window.__aiFixture.submitted, enter: window.__aiFixture.enterPresses } : null,
        text: document.body?.innerText?.slice(0, 200) || '',
        files: document.querySelectorAll('#attachments img').length,
        composer: document.getElementById('composer')?.value ?? null,
      })`).catch((e) => String(e)));
    } catch { /* ignore */ }
  }
  try {
    console.error('overlay buttons:', JSON.stringify(await buttonNames(page)));
    console.error('session:', slim(await readSession()));
    console.error('targets:', JSON.stringify((await listTargets(opts.port)).filter((t) => t.type === 'page').map((t) => t.url.slice(0, 90))));
  } catch { /* ignore */ }
  writeFileSync(join(outDir, 'quick-search.json'), JSON.stringify({ checks, error: String(error), verdict: 'FAIL' }, null, 2));
  process.exitCode = 1;
} finally {
  if (interceptTimer) clearInterval(interceptTimer);
  for (const client of clients) client.close();
  browserClient?.close();
  try { browser.kill(); } catch { /* ignore */ }
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  await cleanupTestExtension(built.path);
}

process.exit(process.exitCode || 0);
