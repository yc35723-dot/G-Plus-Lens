import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CDP, browserWsUrl, listTargets, parseArgs, sleep, waitFor } from './lib/cdp.mjs';
import { cleanupTestExtension, prepareTestExtension } from './lib/ext.mjs';

const opts = parseArgs(process.argv.slice(2));
const source = resolve(process.env.GPLENS_EXT || '.');
const fixtureOrigin = new URL(opts.fixture).origin;
const profile = mkdtempSync(join(tmpdir(), 'gplens-page-query-'));
const outDir = resolve(opts.outDir || 'test/artifacts');
mkdirSync(outDir, { recursive: true });

const checks = [];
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

let browserClient = null;
const clients = [];

try {
  browserClient = await CDP.attach(await browserWsUrl(opts.port));
  const { id: extensionId } = await browserClient.send('Extensions.loadUnpacked', { path: built.path });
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
  const worker = await CDP.attach(swTarget.webSocketDebuggerUrl);
  clients.push(worker);
  await worker.send('Runtime.enable');

  const tabId = await worker.evaluate(`(async()=>{
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => (tab.url || '').startsWith(${JSON.stringify(fixtureOrigin)}))?.id ?? null;
  })()`);
  if (!Number.isInteger(tabId)) throw new Error('fixture tab id was not found');
  await worker.evaluate(`chrome.storage.local.set({
    'gplens:settings': {
      closeOverlayWithPopup: false,
      scrollDuringSelection: true,
      searchInIncognito: false,
      pageQueryMode: 'lens',
    },
  })`);

  await worker.evaluate(`(async()=>{
    const shot = await chrome.tabs.captureVisibleTab(null, { format: 'png' });
    await chrome.storage.session.set({
      'gplens:overlays': { [${tabId}]: { at: Date.now() } },
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      func: (cfg) => { globalThis.__GPLENS_INIT__ = cfg; },
      args: [{
        scrollDuringSelection: true,
        messages: {
          close: 'Close',
          askPage: 'Ask about this page',
          captureError: 'Unable to capture this area.',
        },
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      files: ['content/overlay.js'],
    });
    return shot.length;
  })()`);

  const getAXTree = async () => (await page.send('Accessibility.getFullAXTree')).nodes;
  const queryInput = () => waitFor(
    async () => {
      const nodes = await getAXTree();
      return nodes.find((node) =>
        !node.ignored &&
        ['searchbox', 'textbox'].includes(node.role?.value) &&
        node.name?.value === 'Ask about this page',
      );
    },
    { label: 'accessible page query input', tries: 40, delay: 100 },
  );

  let inputNode = await queryInput();
  record('search field has an accessible name', inputNode.name.value === 'Ask about this page');

  const closeNode = (nodes) => nodes.find((node) =>
    !node.ignored && node.role?.value === 'button' && node.name?.value === 'Close',
  );
  const viewport = await page.evaluate(`({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio })`);
  const closeBounds = async (node) => {
    const response = await page.send('DOM.getBoxModel', {
      backendNodeId: node.backendDOMNodeId,
    });
    return { x: response.model.border[0], y: response.model.border[1] };
  };
  const closeAX = closeNode(await getAXTree());
  const initialClose = await closeBounds(closeAX);
  record(
    'close button starts in the top-right toolbar',
    initialClose.x > viewport.width - 100 && initialClose.y < 60,
    JSON.stringify(initialClose),
  );
  await page.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: 120, y: 180, button: 'left', clickCount: 1, buttons: 1,
  });
  await waitFor(
    async () => !(await getAXTree()).some((node) =>
      !node.ignored && node.name?.value === 'Ask about this page',
    ),
    { label: 'search field hidden during drag' },
  );
  record('search field hides during drag', true);
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: 124, y: 184, button: 'left', buttons: 1,
  });
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: 124, y: 184, button: 'left', clickCount: 1, buttons: 0,
  });
  inputNode = await queryInput();
  record('search field returns after selection is cancelled', Boolean(inputNode));

  await page.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: 140, y: 100, button: 'left', clickCount: 1, buttons: 1,
  });
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: 300, y: 240, button: 'left', buttons: 1,
  });
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: 300, y: 240, button: 'left', clickCount: 1, buttons: 0,
  });
  const selectionPopup = await waitFor(
    () => worker.evaluate(`(async()=>{
      const { 'gplens:popup': popup } = await chrome.storage.session.get('gplens:popup');
      return popup || null;
    })()`),
    { label: 'selection search popup' },
  );
  inputNode = await queryInput();
  const closeAfterSelection = await closeBounds(closeNode(await getAXTree()));
  record(
    'toolbar stays fixed after selecting an area',
    closeAfterSelection.x > viewport.width - 100 &&
      closeAfterSelection.y < 60 &&
      Boolean(inputNode),
    JSON.stringify({ close: closeAfterSelection, inputVisible: Boolean(inputNode) }),
  );
  if (selectionPopup?.windowId != null) {
    await worker.evaluate(`chrome.windows.remove(${selectionPopup.windowId}).catch(()=>{})`);
    await waitFor(
      () => worker.evaluate(`(async()=>{
        const { 'gplens:popup': popup } = await chrome.storage.session.get('gplens:popup');
        return popup == null;
      })()`),
      { label: 'previous popup cleanup' },
    );
  }

  const searchText = '教程';
  const { model: inputModel } = await page.send('DOM.getBoxModel', {
    backendNodeId: inputNode.backendDOMNodeId,
  });
  const clickX = Math.round((inputModel.border[0] + inputModel.border[2]) / 2);
  const clickY = Math.round((inputModel.border[1] + inputModel.border[5]) / 2);
  await page.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: clickX, y: clickY, button: 'left', clickCount: 1, buttons: 1,
  });
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: clickX, y: clickY, button: 'left', clickCount: 1, buttons: 0,
  });
  await waitFor(
    async () => {
      const input = (await getAXTree()).find((node) =>
        !node.ignored &&
        ['searchbox', 'textbox'].includes(node.role?.value) &&
        node.name?.value === 'Ask about this page',
      );
      return input?.properties?.some((property) =>
        property.name === 'focused' && property.value?.value === true,
      );
    },
    { label: 'page query input focus' },
  );
  await page.send('Input.insertText', { text: searchText });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'char', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r',
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
  });

  const handoff = await waitFor(
    () => worker.evaluate(`(async()=>{
      const stored = await chrome.storage.session.get(['gplens:pending', 'gplens:popup']);
      const pending = stored['gplens:pending'];
      const popup = stored['gplens:popup'];
      if (pending?.query !== ${JSON.stringify(searchText)} ||
          !pending.requestId ||
          popup?.requestId !== pending.requestId) return null;
      return { pending, popup };
    })()`),
    { label: 'page query handoff and result popup' },
  );
  const { pending, popup: popupState } = handoff;
  const fullShotSize = await worker.evaluate(`(async()=>{
    const image = await createImageBitmap(await (await fetch(${JSON.stringify(pending.dataUrl)})).blob());
    const size = { width: image.width, height: image.height };
    image.close();
    return size;
  })()`);
  const originalViewport = await page.evaluate(`({ width: innerWidth * devicePixelRatio, height: innerHeight * devicePixelRatio })`);
  record(
    'Enter captures the full visible viewport with the query',
    pending.query === searchText &&
      Math.abs(fullShotSize.width - originalViewport.width) <= 1 &&
      Math.abs(fullShotSize.height - originalViewport.height) <= 1,
    JSON.stringify({ query: pending.query, fullShotSize, originalViewport }),
  );

  record(
    'pending screenshot is associated with its result popup',
    true,
    JSON.stringify({ pendingRequestId: pending.requestId, popupRequestId: popupState?.requestId }),
  );
  if (popupState?.windowId != null) {
    await worker.evaluate(`chrome.windows.remove(${popupState.windowId}).catch(()=>{})`);
  }

  const resultTargetUrl = `${fixtureOrigin}/lens-results.html`;
  await browserClient.send('Target.createTarget', { url: resultTargetUrl });
  const resultTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (target) => target.type === 'page' && target.url === resultTargetUrl,
    ),
    { label: 'Lens results fixture' },
  );
  const resultsPage = await CDP.attach(resultTarget.webSocketDebuggerUrl);
  clients.push(resultsPage);
  await resultsPage.send('Runtime.enable');
  await waitFor(() => resultsPage.evaluate(`document.readyState === 'complete'`), { label: 'results ready' });
  const resultTabId = await waitFor(
    () => worker.evaluate(`(async()=>{
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => tab.url === ${JSON.stringify(resultTargetUrl)})?.id ?? null;
    })()`),
    { label: 'Lens results tab id' },
  );
  await worker.evaluate(`(async()=>{
    await chrome.scripting.executeScript({
      target: { tabId: ${resultTabId} },
      func: (cfg) => { globalThis.__GPLENS_PAGE_QUERY__ = cfg; },
      args: [{
        query: ${JSON.stringify(searchText)},
        fallbackMessage: 'Enter your question in the search field.',
        timeoutMs: 300,
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${resultTabId} },
      files: ['content/lens-query.js'],
    });
  })()`);
  await waitFor(
    () => resultsPage.evaluate(`document.querySelector('#followup')?.dataset.submits === '1'`),
    { label: 'one follow-up submission' },
  );
  const resultState = await resultsPage.evaluate(`({
    query: document.querySelector('#query')?.value,
    submits: Number(document.querySelector('#followup')?.dataset.submits || 0),
    clicks: Number(document.querySelector('#followup')?.dataset.clicks || 0),
    result: document.querySelector('#result')?.textContent,
  })`);
  record(
    'Lens follow-up uses its submit control once',
    resultState.query === searchText &&
      resultState.result === searchText &&
      resultState.submits === 1 &&
      resultState.clicks === 1,
    JSON.stringify(resultState),
  );

  const manualTargetUrl = `${fixtureOrigin}/lens-results.html?manual-only=1`;
  await browserClient.send('Target.createTarget', { url: manualTargetUrl });
  const manualTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (target) => target.type === 'page' && target.url === manualTargetUrl,
    ),
    { label: 'manual-only results fixture' },
  );
  const manualPage = await CDP.attach(manualTarget.webSocketDebuggerUrl);
  clients.push(manualPage);
  await manualPage.send('Runtime.enable');
  await waitFor(() => manualPage.evaluate(`document.readyState === 'complete'`), { label: 'manual-only page ready' });
  const manualTabId = await waitFor(
    () => worker.evaluate(`(async()=>{
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => tab.url === ${JSON.stringify(manualTargetUrl)})?.id ?? null;
    })()`),
    { label: 'manual-only results tab id' },
  );
  await worker.evaluate(`(async()=>{
    await chrome.scripting.executeScript({
      target: { tabId: ${manualTabId} },
      func: (cfg) => { globalThis.__GPLENS_PAGE_QUERY__ = cfg; },
      args: [{
        query: ${JSON.stringify(searchText)},
        requestId: 'manual-verification',
        allowSearch: false,
        fallbackMessage: 'Enter your question in the search field.',
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${manualTabId} },
      files: ['content/lens-query.js'],
    });
  })()`);
  const manualNotice = await waitFor(
    () => manualPage.evaluate(`document.querySelector('[data-gplens-fallback]')?.textContent || null`),
    { label: 'verification manual guidance' },
  );
  const manualState = await manualPage.evaluate(`({
    value: document.querySelector('#query')?.value,
    submits: Number(document.querySelector('#followup')?.dataset.submits || 0),
  })`);
  record(
    'verification pages receive guidance without automatic submission',
    manualNotice.includes('Enter your question') &&
      manualState.value === '' &&
      manualState.submits === 0,
    JSON.stringify(manualState),
  );

  const fallbackTargetUrl = `${fixtureOrigin}/lens-no-results.html`;
  await browserClient.send('Target.createTarget', { url: fallbackTargetUrl });
  const fallbackTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (target) => target.type === 'page' && target.url === fallbackTargetUrl,
    ),
    { label: 'unsupported Lens results fixture' },
  );
  const fallbackPage = await CDP.attach(fallbackTarget.webSocketDebuggerUrl);
  clients.push(fallbackPage);
  await fallbackPage.send('Runtime.enable');
  await waitFor(() => fallbackPage.evaluate(`document.readyState === 'complete'`), { label: 'fallback page ready' });
  const fallbackTabId = await waitFor(
    () => worker.evaluate(`(async()=>{
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => tab.url === ${JSON.stringify(fallbackTargetUrl)})?.id ?? null;
    })()`),
    { label: 'unsupported result tab id' },
  );
  await worker.evaluate(`(async()=>{
    await chrome.scripting.executeScript({
      target: { tabId: ${fallbackTabId} },
      func: (cfg) => { globalThis.__GPLENS_PAGE_QUERY__ = cfg; },
      args: [{
        query: ${JSON.stringify(searchText)},
        fallbackMessage: 'Enter your question in the search field.',
        timeoutMs: 100,
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${fallbackTabId} },
      files: ['content/lens-query.js'],
    });
  })()`);
  const fallback = await waitFor(
    () => fallbackPage.evaluate(`document.querySelector('[data-gplens-fallback]')?.textContent || null`),
    { label: 'manual follow-up fallback', tries: 30, delay: 50 },
  );
  record('unsupported result page shows manual input guidance', fallback.includes('Enter your question'));

  const noSubmitTargetUrl = `${fixtureOrigin}/lens-no-submit-control.html`;
  await browserClient.send('Target.createTarget', { url: noSubmitTargetUrl });
  const noSubmitTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (target) => target.type === 'page' && target.url === noSubmitTargetUrl,
    ),
    { label: 'results page without submit control' },
  );
  const noSubmitPage = await CDP.attach(noSubmitTarget.webSocketDebuggerUrl);
  clients.push(noSubmitPage);
  await noSubmitPage.send('Runtime.enable');
  await waitFor(() => noSubmitPage.evaluate(`document.readyState === 'complete'`), { label: 'no-submit page ready' });
  const noSubmitTabId = await waitFor(
    () => worker.evaluate(`(async()=>{
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => tab.url === ${JSON.stringify(noSubmitTargetUrl)})?.id ?? null;
    })()`),
    { label: 'results page without submit control tab id' },
  );
  await worker.evaluate(`(async()=>{
    await chrome.scripting.executeScript({
      target: { tabId: ${noSubmitTabId} },
      func: (cfg) => { globalThis.__GPLENS_PAGE_QUERY__ = cfg; },
      args: [{
        query: ${JSON.stringify(searchText)},
        fallbackMessage: 'Enter your question in the search field.',
        submitFallbackMessage: 'Question filled; press Enter or click Search.',
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${noSubmitTabId} },
      files: ['content/lens-query.js'],
    });
  })()`);
  const noSubmitOutcome = await waitFor(
    () => noSubmitPage.evaluate(`(()=>{
      const notice = document.querySelector('[data-gplens-fallback]');
      const form = document.querySelector('form');
      return Number(form?.dataset.enterPresses) > 0 ||
        notice ||
        location.href !== ${JSON.stringify(noSubmitTargetUrl)}
        ? {
          url: location.href,
          notice: notice?.textContent || '',
          enterPresses: Number(form?.dataset.enterPresses || 0),
          query: form?.dataset.query || '',
        }
        : null;
    })()`),
    { label: 'Enter key event without submit control' },
  );
  record(
    'Enter is dispatched when no submit control exists',
    noSubmitOutcome.url === noSubmitTargetUrl &&
      noSubmitOutcome.enterPresses === 1 &&
      noSubmitOutcome.query === searchText &&
      !noSubmitOutcome.notice,
    JSON.stringify(noSubmitOutcome),
  );

  const searchControlTargetUrl = `${fixtureOrigin}/lens-search-control.html`;
  await browserClient.send('Target.createTarget', { url: searchControlTargetUrl });
  const searchControlTarget = await waitFor(
    async () => (await listTargets(opts.port)).find(
      (target) => target.type === 'page' && target.url === searchControlTargetUrl,
    ),
    { label: 'results page with a search control' },
  );
  const searchControlPage = await CDP.attach(searchControlTarget.webSocketDebuggerUrl);
  clients.push(searchControlPage);
  await searchControlPage.send('Runtime.enable');
  await waitFor(
    () => searchControlPage.evaluate(`document.readyState === 'complete'`),
    { label: 'search-control page ready' },
  );
  const searchControlTabId = await waitFor(
    () => worker.evaluate(`(async()=>{
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => tab.url === ${JSON.stringify(searchControlTargetUrl)})?.id ?? null;
    })()`),
    { label: 'search-control tab id' },
  );
  await worker.evaluate(`(async()=>{
    await chrome.scripting.executeScript({
      target: { tabId: ${searchControlTabId} },
      func: (cfg) => { globalThis.__GPLENS_PAGE_QUERY__ = cfg; },
      args: [{
        query: ${JSON.stringify(searchText)},
        fallbackMessage: 'Enter your question in the search field.',
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${searchControlTabId} },
      files: ['content/lens-query.js'],
    });
  })()`);
  const searchControlState = await waitFor(
    () => searchControlPage.evaluate(`document.querySelector('form')?.dataset.clicks === '1'`),
    { label: 'search control clicked' },
  );
  const searchControlResult = await searchControlPage.evaluate(`({
    query: document.querySelector('#query')?.value,
    clicks: Number(document.querySelector('form')?.dataset.clicks || 0),
    result: document.querySelector('#result')?.textContent,
  })`);
  record(
    'clickable search control is activated automatically',
    searchControlState && searchControlResult.query === searchText &&
      searchControlResult.clicks === 1 && searchControlResult.result === searchText,
    JSON.stringify(searchControlResult),
  );

  const delayedTargetUrl = `${fixtureOrigin}/lens-results-delayed.html`;
  const delayedPage = page;
  await delayedPage.send('Fetch.enable', {
    patterns: [{
      urlPattern: `${fixtureOrigin}/page-load-blocker.png`,
      requestStage: 'Request',
    }],
  });
  await delayedPage.send('Page.navigate', { url: delayedTargetUrl });
  await waitFor(
    () => delayedPage.evaluate(`document.readyState === 'interactive' && !!window.insertFollowupField`),
    { label: 'delayed results DOM before load' },
  );
  const blockedLoadRequest = await waitFor(
    () => delayedPage.events.find((event) =>
      event.method === 'Fetch.requestPaused' &&
      event.params.request.url === `${fixtureOrigin}/page-load-blocker.png`,
    ),
    { label: 'load-blocking fixture request' },
  );
  const delayedTabId = await waitFor(
    () => worker.evaluate(`(async()=> {
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => tab.url === ${JSON.stringify(delayedTargetUrl)})?.id ?? null;
    })()`),
    { label: 'delayed results tab id' },
  );
  await worker.evaluate(`(async()=> {
    await chrome.scripting.executeScript({
      target: { tabId: ${delayedTabId} },
      func: (cfg) => { globalThis.__GPLENS_PAGE_QUERY__ = cfg; },
      args: [{
        query: ${JSON.stringify(searchText)},
        fallbackMessage: 'Enter your question in the search field.',
        submitFallbackMessage: 'Question filled; press Enter or click Search.',
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${delayedTabId} },
      files: ['content/lens-query.js'],
    });
  })()`);
  await delayedPage.evaluate('window.installHydrationOnLoad()');
  await delayedPage.evaluate('window.insertFollowupField()');
  const beforeLoadState = await delayedPage.evaluate(`({
    query: document.querySelector('#query')?.value || '',
    prematureSubmits: Number(document.querySelector('#followup')?.dataset.prematureSubmits || 0),
    submits: Number(document.querySelector('#followup')?.dataset.submits || 0),
    clicks: Number(document.querySelector('#followup')?.dataset.clicks || 0),
    readyState: document.readyState,
  })`);
  await delayedPage.send('Fetch.continueRequest', {
    requestId: blockedLoadRequest.params.requestId,
  });
  await waitFor(
    () => delayedPage.evaluate(`document.readyState === 'complete'`),
    { label: 'hydration fixture load completion' },
  );
  const delayedState = await delayedPage.evaluate(`({
    query: document.querySelector('#query')?.value,
    submits: Number(document.querySelector('#followup')?.dataset.submits || 0),
    clicks: Number(document.querySelector('#followup')?.dataset.clicks || 0),
    result: document.querySelector('#result')?.textContent,
    hydrated: document.querySelector('#followup')?.dataset.hydrated === 'true',
    readyState: document.readyState,
  })`);
  record(
    'page question waits for the Google form to hydrate before submitting',
    beforeLoadState.readyState === 'interactive' &&
      beforeLoadState.query === '' &&
      beforeLoadState.prematureSubmits === 0 &&
      beforeLoadState.submits === 0 &&
      beforeLoadState.clicks === 0 &&
      delayedState.hydrated &&
      delayedState.readyState === 'complete' &&
      delayedState.query === searchText &&
      delayedState.result === searchText &&
      delayedState.submits === 1 &&
      delayedState.clicks === 1,
    JSON.stringify({ beforeLoadState, afterLoadState: delayedState }),
  );

  const failed = checks.filter((check) => !check.pass);
  const summary = { checks, failed: failed.length, verdict: failed.length ? 'FAIL' : 'PASS' };
  writeFileSync(join(outDir, 'page-query.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ failed: failed.length, verdict: summary.verdict }, null, 2));
  if (failed.length) process.exitCode = 1;
} catch (error) {
  console.error('FAILED', String(error));
  process.exitCode = 1;
} finally {
  for (const client of clients) client.close();
  browserClient?.close();
  try { browser.kill(); } catch { /* ignore */ }
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  await cleanupTestExtension(built.path);
}

process.exit(process.exitCode || 0);
