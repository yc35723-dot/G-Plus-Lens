import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CDP, browserWsUrl, listTargets, parseArgs, sleep, waitFor } from './lib/cdp.mjs';
import { cleanupTestExtension, prepareTestExtension } from './lib/ext.mjs';

const opts = parseArgs(process.argv.slice(2));
const source = resolve(process.env.GPLENS_EXT || '.');
const fixtureOrigin = new URL(opts.fixture).origin;
const aiFixtureHtml = readFileSync(resolve('test/ai-fixture.html'), 'utf8');
const outDir = resolve(opts.outDir || 'test/artifacts');
const profile = mkdtempSync(join(tmpdir(), 'gplens-ai-query-'));
mkdirSync(outDir, { recursive: true });

const checks = [];
const slim = (value) => JSON.stringify(value, (key, item) =>
  key === 'dataUrl' && typeof item === 'string' ? `<dataUrl ${item.length} chars>` : item);
const record = (name, pass, detail = '') => {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const built = await prepareTestExtension({ source });
const browser = spawn(opts.browser, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${opts.port}`,
  '--enable-unsafe-extension-debugging',
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

const clients = [];
let browserClient = null;
let popupClient = null;
let scenario = 'ok';
let scenarioRevision = 0;
const handledRequests = new Set();
const fulfilledUrls = [];
let popupWindowId = null;
let fixtureWindowId = null;
let fixtureTabId = null;
let extensionId = '';
let interceptTimer = null;

async function pumpInterception() {
  if (!popupClient) return;
  for (const event of popupClient.events) {
    if (event.method !== 'Fetch.requestPaused') continue;
    const { requestId, request } = event.params;
    if (handledRequests.has(requestId)) continue;
    handledRequests.add(requestId);
    fulfilledUrls.push(request.url);
    try {
      if (/\/ai(?:\?|$)/.test(new URL(request.url).pathname)) {
        if (scenario === 'missing') {
          const missingHtml = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Google 搜尋</title></head><body><main id="app"><p>沒有輸入框</p></main></body></html>';
          await popupClient.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from(missingHtml, 'utf8').toString('base64'),
          });
          continue;
        }
        const html = aiFixtureHtml.replace('__AI_SCENARIO__', scenario);
        await popupClient.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(html, 'utf8').toString('base64'),
        });
      } else {
        if (scenario === 'verify' && /\/sorry\/index/.test(new URL(request.url).pathname)) {
          const sorryHtml = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Sorry</title></head><body><p>請證明你不是機器人</p></body></html>';
          await popupClient.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from(sorryHtml, 'utf8').toString('base64'),
          });
          continue;
        }
        await popupClient.send('Fetch.continueRequest', { requestId });
      }
    } catch (error) {
      console.error('interception failed', request.url, String(error));
    }
  }
}

function attachPopupTarget(target, label) {
  return CDP.attach(target.webSocketDebuggerUrl).then(async (client) => {
    clients.push(client);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    await client.send('Fetch.enable', {
      patterns: [{ urlPattern: 'https://www.google.com/*', requestStage: 'Request' }],
    });
    popupClient = client;
    console.log(`popup target attached (${label}):`, target.url);
    return client;
  });
}

async function waitForPopupTarget(urlPrefix, previousIds) {
  return waitFor(
    async () => {
      const target = (await listTargets(opts.port)).find(
        (item) =>
          item.type === 'page' &&
          item.url.startsWith(urlPrefix) &&
          !previousIds.has(item.id),
      );
      return target || null;
    },
    { label: `popup target ${urlPrefix}` },
  );
}

async function typeInOverlay(page, previousQuery, nextQuery) {
  const getAXTree = async () => (await page.send('Accessibility.getFullAXTree')).nodes;
  const waitInput = () => waitFor(
    async () => {
      const node = (await getAXTree()).find((item) =>
        !item.ignored &&
        ['searchbox', 'textbox'].includes(item.role?.value) &&
        item.name?.value === 'Ask about this page',
      );
      return node || null;
    },
    { label: 'overlay query field', tries: 40, delay: 100 },
  );
  const inputNode = await waitInput();
  const { model } = await page.send('DOM.getBoxModel', { backendNodeId: inputNode.backendDOMNodeId });
  const x = Math.round((model.border[0] + model.border[2]) / 2);
  const y = Math.round((model.border[1] + model.border[5]) / 2);
  await page.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1,
  });
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0,
  });
  await waitFor(
    async () => {
      const input = (await getAXTree()).find((item) =>
        !item.ignored &&
        ['searchbox', 'textbox'].includes(item.role?.value) &&
        item.name?.value === 'Ask about this page',
      );
      return input?.properties?.some(
        (property) => property.name === 'focused' && property.value?.value === true,
      );
    },
    { label: 'overlay input focus' },
  );
  if (previousQuery) {
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65,
    });
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65,
    });
  }
  await page.send('Input.insertText', { text: nextQuery });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'char', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r',
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
  });
}

async function readAiJob() {
  return JSON.parse(await workerEvaluate(`(async()=>{
    const stored = await chrome.storage.session.get(['gplens:ai', 'gplens:popup', 'gplens:pending']);
    return JSON.stringify(stored);
  })()`));
}

async function workerEvaluate(expression) {
  return worker.evaluate(expression);
}

let worker = null;

try {
  browserClient = await CDP.attach(await browserWsUrl(opts.port));
  clients.push(browserClient);
  const loaded = await browserClient.send('Extensions.loadUnpacked', { path: built.path });
  extensionId = loaded.id;
  await sleep(800);

  await browserClient.send('Target.createTarget', { url: opts.fixture });
  const pageTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (target) => target.type === 'page' && target.url.startsWith(fixtureOrigin),
    ),
    { label: 'page query fixture' },
  );
  const page = await CDP.attach(pageTarget.webSocketDebuggerUrl);
  clients.push(page);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('DOM.enable');
  await page.send('Accessibility.enable');
  await waitFor(() => page.evaluate(`document.readyState === 'complete'`), { label: 'fixture ready' });

  const swTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (target) => target.type === 'service_worker' && target.url.includes(extensionId),
    ),
    { label: 'service worker' },
  );
  worker = await CDP.attach(swTarget.webSocketDebuggerUrl);
  clients.push(worker);
  await worker.send('Runtime.enable');

  fixtureTabId = await waitFor(
    () => workerEvaluate(`(async()=>{
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => (tab.url || '').startsWith(${JSON.stringify(fixtureOrigin)}))?.id ?? null;
    })()`),
    { label: 'fixture tab visible to the extension', tries: 60, delay: 150 },
  );
  if (!Number.isInteger(fixtureTabId)) throw new Error('fixture tab id was not found');
  fixtureWindowId = await workerEvaluate(`(async()=>{
    const tab = await chrome.tabs.get(${fixtureTabId});
    return tab.windowId;
  })()`);

  const settings = await workerEvaluate(`(async()=>{
    await chrome.storage.local.set({
      'gplens:settings': {
        closeOverlayWithPopup: true,
        scrollDuringSelection: true,
        searchInIncognito: false,
      },
    });
    const stored = await chrome.storage.local.get('gplens:settings');
    return JSON.stringify(stored['gplens:settings']);
  })()`).then(JSON.parse);
  record(
    'settings: legacy settings without pageQueryMode normalize to AI Mode in the background',
    !('pageQueryMode' in settings),
    JSON.stringify(settings),
  );

  await workerEvaluate(`(async()=>{
    const shot = await chrome.tabs.captureVisibleTab(null, { format: 'png' });
    await chrome.storage.session.set({
      'gplens:overlays': { [${fixtureTabId}]: { at: Date.now() } },
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${fixtureTabId} },
      func: (cfg) => { globalThis.__GPLENS_INIT__ = cfg; },
      args: [{
        scrollDuringSelection: true,
        messages: {
          close: 'Close',
          askPage: 'Ask about this page',
          captureError: 'Unable to capture this area.',
          queryError: 'Unable to start this page search.',
        },
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${fixtureTabId} },
      files: ['content/overlay.js'],
    });
    return shot.length;
  })()`);

  // Pre-create a normal popup that the background will reuse for AI Mode.
  const beforeTargets = new Set((await listTargets(opts.port)).map((target) => target.id));
  const popupInfo = await workerEvaluate(`(async()=>{
    const win = await chrome.windows.create({
      url: 'about:blank', type: 'popup', focused: false, left: 30, top: 30, width: 420, height: 720,
    });
    return JSON.stringify({ windowId: win.id, tabId: win.tabs?.[0]?.id });
  })()`).then(JSON.parse);
  popupWindowId = popupInfo.windowId;
  const popupTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (item) => item.type === 'page' && item.url === 'about:blank' && !beforeTargets.has(item.id),
    ),
    { label: 'pre-created popup target' },
  );
  await attachPopupTarget(popupTarget, 'initial');
  interceptTimer = setInterval(() => { pumpInterception(); }, 25);
  await workerEvaluate(`(async()=>{
    await chrome.storage.session.set({
      'gplens:popup': { windowId: ${popupWindowId}, incognito: false, requestId: 'pre-existing' },
    });
    await chrome.windows.update(${fixtureWindowId}, { focused: true });
    await chrome.tabs.update(${fixtureTabId}, { active: true });
    await new Promise((r) => setTimeout(r, 250));
  })()`);

  // ---------- Scenario 1: AI Mode success ----------
  const query1 = '這是什麼圖片';
  await typeInOverlay(page, '', query1);
  const aiHandoff = await waitFor(
    async () => {
      const stored = await readAiJob();
      const job = Object.values(stored['gplens:ai'] || {})[0];
      const popup = stored['gplens:popup'];
      if (!job || !popup || popup.requestId !== job.requestId) return null;
      return { job, popup, pending: stored['gplens:pending'] || null };
    },
    { label: 'AI Mode job and popup handoff' },
  );
  record(
    'Enter in the overlay search bar opens the AI Mode flow with the trimmed query',
    aiHandoff.job.query === query1 &&
      aiHandoff.popup.windowId === popupWindowId &&
      aiHandoff.popup.incognito === false &&
      aiHandoff.job.windowId === popupWindowId &&
      aiHandoff.job.lang.length > 0 &&
      aiHandoff.job.dataUrl.startsWith('data:image/png;base64,') &&
      aiHandoff.pending == null,
    JSON.stringify({
      query: aiHandoff.job.query,
      windowId: aiHandoff.job.windowId,
      lang: aiHandoff.job.lang,
      screenshotBytes: aiHandoff.job.dataUrl.length,
      pending: aiHandoff.pending,
    }),
  );
  const screenshotSize1 = await workerEvaluate(`(async()=>{
    const image = await createImageBitmap(await (await fetch(${JSON.stringify(aiHandoff.job.dataUrl)})).blob());
    const size = { width: image.width, height: image.height };
    image.close();
    return size;
  })()`);
  const viewport = await page.evaluate(`JSON.stringify({ width: innerWidth * devicePixelRatio, height: innerHeight * devicePixelRatio })`).then(JSON.parse);
  record(
    'AI Mode handoff uses the full visible viewport screenshot',
    Math.abs(screenshotSize1.width - viewport.width) <= 1 && Math.abs(screenshotSize1.height - viewport.height) <= 1,
    JSON.stringify({ screenshotSize1, viewport }),
  );

  await waitFor(
    () => popupClient.evaluate(`window.__aiFixture?.submitted === ${JSON.stringify(query1)}`),
    { label: 'AI Mode screenshot + query submitted', tries: 200, delay: 100 },
  );
  const okState = await popupClient.evaluate(`JSON.stringify({
    scenario: window.__aiFixture.scenario,
    pasted: window.__aiFixture.pasted,
    enterPresses: window.__aiFixture.enterPresses,
    buttonClicks: window.__aiFixture.buttonClicks,
    inputs: window.__aiFixture.inputs,
    changes: window.__aiFixture.changes,
    submitted: window.__aiFixture.submitted,
    composerValue: document.getElementById('composer')?.value,
    attachmentImgs: document.querySelectorAll('#attachments img').length,
    href: location.href,
    title: document.title,
    body: document.body.innerText,
  })`).then(JSON.parse);
  record(
    'AI Mode page receives the screenshot as a pasted image file',
    okState.pasted.length === 1 &&
      okState.pasted[0].length === 1 &&
      okState.pasted[0][0].name === 'screenshot.png' &&
      okState.pasted[0][0].type === 'image/png' &&
      okState.pasted[0][0].size > 1000 &&
      okState.attachmentImgs === 1 &&
      okState.body.includes('screenshot.png'),
    JSON.stringify(okState.pasted),
  );
  record(
    'AI Mode page receives the question and is submitted with Enter only',
    okState.composerValue === query1 &&
      okState.inputs >= 1 &&
      okState.changes >= 1 &&
      okState.enterPresses === 1 &&
      okState.buttonClicks === 0 &&
      okState.submitted === query1 &&
      okState.href.startsWith('https://www.google.com/search?') &&
      okState.href.includes('udm=50') &&
      okState.title.includes(query1),
    JSON.stringify({
      composerValue: okState.composerValue,
      enterPresses: okState.enterPresses,
      buttonClicks: okState.buttonClicks,
      submitted: okState.submitted,
      href: okState.href,
      title: okState.title,
    }),
  );
  const afterSuccess = await waitFor(
    async () => {
      const stored = await readAiJob();
      if (stored['gplens:ai']) return null;
      return stored;
    },
    { label: 'AI Mode job cleared after success' },
  );
  record(
    'AI Mode success clears the session job and leaves no pending Lens state',
    afterSuccess['gplens:ai'] == null && afterSuccess['gplens:pending'] == null &&
      afterSuccess['gplens:popup']?.windowId === popupWindowId,
    slim(afterSuccess),
  );
  const popupWindowState = await workerEvaluate(`(async()=>{
    const win = await chrome.windows.get(${popupWindowId});
    const tabs = await chrome.tabs.query({ windowId: ${popupWindowId} });
    return JSON.stringify({ type: win.type, incognito: win.incognito, tabCount: tabs.length, url: tabs[0]?.url });
  })()`).then(JSON.parse);
  record(
    'AI Mode runs in a normal popup window',
    popupWindowState.type === 'popup' && popupWindowState.incognito === false &&
      popupWindowState.tabCount === 1 && popupWindowState.url.startsWith('https://www.google.com/search?'),
    JSON.stringify(popupWindowState),
  );

  // ---------- Scenario 2: paste is ignored -> automatic Lens fallback in the same popup ----------
  scenario = 'nopaste';
  scenarioRevision += 1;
  await workerEvaluate(`(async()=>{
    await chrome.windows.update(${fixtureWindowId}, { focused: true });
    await chrome.tabs.update(${fixtureTabId}, { active: true });
    await new Promise((r) => setTimeout(r, 250));
  })()`);
  const query2 = '第二個問題';
  await typeInOverlay(page, query1, query2);
  const viewerTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (item) => item.type === 'page' && item.url.startsWith(`chrome-extension://${extensionId}/viewer/viewer.html`),
    ),
    { label: 'Lens viewer fallback after paste failure', tries: 250, delay: 100 },
  );
  const fallbackState = await readAiJob();
  const followupAfterFallback = await workerEvaluate(`(async()=>{
    const stored = await chrome.storage.session.get('gplens:followup');
    return JSON.stringify(stored['gplens:followup'] ?? null);
  })()`).then(JSON.parse);
  const popupTabAfterFallback = await workerEvaluate(`(async()=>{
    const tabs = await chrome.tabs.query({ windowId: ${popupWindowId} });
    return JSON.stringify({ tabId: tabs[0]?.id, url: tabs[0]?.url });
  })()`).then(JSON.parse);
  record(
    'ignored paste in AI Mode automatically falls back to the Lens viewer flow',
    viewerTarget.url.startsWith(`chrome-extension://${extensionId}/viewer/viewer.html`) &&
      popupTabAfterFallback.url === viewerTarget.url &&
      fallbackState['gplens:ai'] == null &&
      fallbackState['gplens:pending']?.query === query2 &&
      fallbackState['gplens:pending']?.dataUrl?.startsWith('data:image/png;base64,'),
    JSON.stringify({
      viewerUrl: viewerTarget.url,
      pendingQuery: fallbackState['gplens:pending']?.query,
      pendingRequestId: fallbackState['gplens:pending']?.requestId,
      popup: fallbackState['gplens:popup'],
      tabId: popupTabAfterFallback.tabId,
    }),
  );
  record(
    'Lens fallback reuses the AI Mode popup and seeds the Lens follow-up job for the same query',
    fallbackState['gplens:popup']?.windowId === popupWindowId &&
      fallbackState['gplens:popup']?.requestId === fallbackState['gplens:pending']?.requestId &&
      Boolean(followupAfterFallback?.[String(popupTabAfterFallback.tabId)]) &&
      followupAfterFallback[String(popupTabAfterFallback.tabId)].query === query2,
    JSON.stringify({ followup: followupAfterFallback, tabId: popupTabAfterFallback.tabId }),
  );
  const fallbackScreenshotSize = await workerEvaluate(`(async()=>{
    const image = await createImageBitmap(await (await fetch(${JSON.stringify(fallbackState['gplens:pending'].dataUrl)})).blob());
    const size = { width: image.width, height: image.height };
    image.close();
    return size;
  })()`);
  record(
    'Lens fallback receives the same full-viewport screenshot',
    Math.abs(fallbackScreenshotSize.width - screenshotSize1.width) <= 1 &&
      Math.abs(fallbackScreenshotSize.height - screenshotSize1.height) <= 1,
    JSON.stringify({ fallbackScreenshotSize, screenshotSize1 }),
  );
  const fallbackSnapshots = await popupClient.evaluate(`JSON.stringify({
    submitted: window.__aiFixture?.submitted ?? null,
    pasteCalls: window.__aiFixture?.pasted?.length ?? null,
    href: location.href,
  })`).catch((error) => ({ error: String(error) }));
  record(
    'ignored-paste AI page never submits the question',
    fallbackSnapshots.submitted === null || fallbackSnapshots.submitted === undefined,
    JSON.stringify(fallbackSnapshots),
  );

  // ---------- Scenario 3: verification page -> Lens fallback ----------
  scenario = 'verify';
  scenarioRevision += 1;
  await workerEvaluate(`(async()=>{
    await chrome.windows.update(${fixtureWindowId}, { focused: true });
    await chrome.tabs.update(${fixtureTabId}, { active: true });
    await new Promise((r) => setTimeout(r, 250));
  })()`);
  const query3 = '第三個問題';
  const beforeVerifyViewer = viewerTarget.url;
  await typeInOverlay(page, query2, query3);
  await waitFor(
    async () => {
      const stored = await readAiJob();
      return stored['gplens:ai'] == null &&
        stored['gplens:pending']?.query === query3 &&
        stored['gplens:popup']?.requestId === stored['gplens:pending']?.requestId;
    },
    { label: 'verification page falls back to Lens viewer', tries: 250, delay: 100 },
  );
  const afterVerify = await readAiJob();
  record(
    'Google verification redirect during AI Mode falls back to Lens with the new query',
    afterVerify['gplens:ai'] == null &&
      afterVerify['gplens:pending']?.query === query3 &&
      afterVerify['gplens:popup']?.windowId === popupWindowId &&
      viewerTarget.url.startsWith(`chrome-extension://${extensionId}/viewer/viewer.html`),
    JSON.stringify({
      beforeVerifyViewer,
      pendingQuery: afterVerify['gplens:pending']?.query,
      popup: afterVerify['gplens:popup'],
    }).replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, '<png>'),
  );

  // ---------- Scenario 4: Enter ignored, send button fallback succeeds ----------
  scenario = 'button';
  scenarioRevision += 1;
  await workerEvaluate(`(async()=>{
    await chrome.windows.update(${fixtureWindowId}, { focused: true });
    await chrome.tabs.update(${fixtureTabId}, { active: true });
    await new Promise((r) => setTimeout(r, 250));
  })()`);
  const query4 = '按鈕送出';
  await typeInOverlay(page, query3, query4);
  await waitFor(
    () => popupClient.evaluate(`window.__aiFixture?.submitted === ${JSON.stringify(query4)}`).catch(() => false),
    { label: 'send button fallback submits the AI query', tries: 200, delay: 100 },
  );
  const buttonState = await popupClient.evaluate(`JSON.stringify({
    scenario: window.__aiFixture.scenario,
    pasted: window.__aiFixture.pasted,
    enterPresses: window.__aiFixture.enterPresses,
    buttonClicks: window.__aiFixture.buttonClicks,
    submitted: window.__aiFixture.submitted,
    composerValue: document.getElementById('composer')?.value,
    href: location.href,
  })`).then(JSON.parse);
  record(
    'when Enter is ignored the visible send button is clicked once after Enter',
    buttonState.scenario === 'button' &&
      buttonState.pasted.length === 1 &&
      buttonState.enterPresses === 1 &&
      buttonState.buttonClicks === 1 &&
      buttonState.submitted === query4 &&
      buttonState.composerValue === query4 &&
      buttonState.href.includes('udm=50'),
    JSON.stringify(buttonState),
  );
  const afterButton = await waitFor(
    async () => {
      const stored = await readAiJob();
      return stored['gplens:ai'] == null ? stored : null;
    },
    { label: 'session cleaned after button submission' },
  );
  record(
    'reusing the Lens viewer popup for AI Mode clears its stale pending Lens state',
    afterButton['gplens:ai'] == null && afterButton['gplens:pending'] == null &&
      afterButton['gplens:popup']?.windowId === popupWindowId,
    slim(afterButton),
  );

  // ---------- Scenario 5: closing the AI popup cancels the job and cleans overlays ----------
  scenario = 'nopaste';
  await workerEvaluate(`(async()=>{
    await chrome.windows.update(${fixtureWindowId}, { focused: true });
    await chrome.tabs.update(${fixtureTabId}, { active: true });
    await new Promise((r) => setTimeout(r, 250));
  })()`);
  const query5 = '中途關閉';
  await typeInOverlay(page, query4, query5);
  await waitFor(
    async () => {
      const stored = await readAiJob();
      return stored['gplens:ai'] && Object.values(stored['gplens:ai'])[0]?.query === query5;
    },
    { label: 'AI Mode waiting on paste before closing' },
  );
  await workerEvaluate(`chrome.windows.remove(${popupWindowId})`);
  await waitFor(
    async () => {
      const stored = await readAiJob();
      return stored['gplens:ai'] == null && stored['gplens:popup'] == null &&
        stored['gplens:pending'] == null;
    },
    { label: 'AI popup close cleanup' },
  );
  const afterClose = await workerEvaluate(`(async()=>{
    const stored = await chrome.storage.session.get(['gplens:ai', 'gplens:popup', 'gplens:pending', 'gplens:overlays']);
    const tabs = await chrome.tabs.query({});
    return JSON.stringify({ stored, tabUrls: tabs.map((tab) => tab.url) });
  })()`).then(JSON.parse);
  const overlayStillThere = await page.evaluate(`Boolean(document.getElementById('gplens-overlay-host'))`);
  record(
    'closing the AI Mode popup cancels the job, restores the page, and does not fall back',
    afterClose.stored['gplens:ai'] == null && afterClose.stored['gplens:popup'] == null &&
      afterClose.stored['gplens:pending'] == null && afterClose.stored['gplens:overlays'] == null &&
      !overlayStillThere &&
      !afterClose.tabUrls.some((url) => url?.startsWith(`chrome-extension://${extensionId}/viewer/`)) &&
      Boolean(fallbackState['gplens:pending']),
    JSON.stringify({
      storedKeys: Object.keys(afterClose.stored),
      tabUrls: afterClose.tabUrls,
      overlayStillThere,
      intercepted: fulfilledUrls,
    }),
  );

  const failed = checks.filter((check) => !check.pass);
  const summary = { checks, failed: failed.length, verdict: failed.length ? 'FAIL' : 'PASS' };
  writeFileSync(join(outDir, 'ai-query.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ failed: failed.length, verdict: summary.verdict }, null, 2));
  if (failed.length) process.exitCode = 1;
} catch (error) {
  console.error('FAILED', String(error));
  if (popupClient) {
    try {
      console.error('popup href:', await popupClient.evaluate('location.href'));
    } catch { /* ignore */ }
  }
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
