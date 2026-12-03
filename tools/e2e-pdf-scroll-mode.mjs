import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CDP, browserWsUrl, listTargets, parseArgs, sleep, waitFor } from './lib/cdp.mjs';
import { cleanupTestExtension, prepareTestExtension } from './lib/ext.mjs';

const opts = parseArgs(process.argv.slice(2));
const source = resolve(process.env.GPLENS_EXT || '.');
const outDir = resolve(opts.outDir || 'test/artifacts');
const pdfPath = join(outDir, 'scroll-mode-fixture.pdf');
const fixture = 'http://127.0.0.1:8471/artifacts/scroll-mode-fixture.pdf';
const profile = mkdtempSync(join(tmpdir(), 'gplens-pdf-scroll-mode-'));

function createPdf() {
  const firstPage = '0.9 0.1 0.1 rg\n0 0 612 792 re f\n';
  const secondPage = '0.1 0.2 0.9 rg\n0 0 612 792 re f\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /ProcSet [/PDF] >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(firstPage, 'ascii')} >>\nstream\n${firstPage}endstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /ProcSet [/PDF] >> /Contents 6 0 R >>',
    `<< /Length ${Buffer.byteLength(secondPage, 'ascii')} >>\nstream\n${secondPage}endstream`,
  ];
  let document = '%PDF-1.4\n';
  const offsets = [0];

  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(document, 'ascii'));
    document += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(document, 'ascii');
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    document += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(document, 'ascii');
}

mkdirSync(outDir, { recursive: true });
writeFileSync(pdfPath, createPdf());
const built = await prepareTestExtension({ source });
const browser = spawn(opts.browser, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${opts.port}`,
  '--enable-unsafe-extension-debugging',
  '--window-size=1280,900',
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

let browserClient = null;
let page = null;
let worker = null;
let tabId = null;

async function readPageValue(expression) {
  return page.evaluate(expression);
}

async function captureVisibleTab() {
  return worker.evaluate(`(async () => {
    const tab = await chrome.tabs.get(${tabId});
    return chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  })()`);
}

async function clickAt(x, y) {
  await page.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
    buttons: 1,
  });
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
    buttons: 0,
  });
}

try {
  if (built.manifest.permissions.includes('debugger')) {
    throw new Error('The extension must not request the debugger permission');
  }

  browserClient = await CDP.attach(await browserWsUrl(opts.port));
  const { id: extensionId } = await browserClient.send(
    'Extensions.loadUnpacked',
    { path: built.path },
  );
  await sleep(700);

  const { targetId } = await browserClient.send('Target.createTarget', { url: fixture });
  const pageTarget = await waitFor(async () => (
    await listTargets(opts.port)
  ).find((target) => target.id === targetId && target.type === 'page'), {
    label: 'PDF page target',
  });
  page = await CDP.attach(pageTarget.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await waitFor(() => page.evaluate('document.readyState === "complete"'), {
    label: 'PDF viewer document',
  });

  const serviceWorkerTarget = await waitFor(async () => (
    await listTargets(opts.port)
  ).find((target) => target.type === 'service_worker' && target.url.includes(extensionId)), {
    label: 'extension service worker',
  });
  worker = await CDP.attach(serviceWorkerTarget.webSocketDebuggerUrl);
  await worker.send('Runtime.enable');

  tabId = await waitFor(async () => worker.evaluate(`(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((item) => (item.url || '').includes('scroll-mode-fixture.pdf'));
    return tab?.id ?? null;
  })()`), { label: 'PDF tab URL' });
  await worker.evaluate(`chrome.tabs.update(${tabId}, { active: true })`);
  await waitFor(async () => worker.evaluate(`chrome.tabs.get(${tabId}).then((tab) => tab.status === 'complete')`), {
    label: 'PDF viewer load',
  });
  await sleep(1000);

  await worker.evaluate(`(async () => {
    await chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      func: (config) => { globalThis.__GPLENS_INIT__ = config; },
      args: [{
        shot: null,
        scrollDuringSelection: true,
        enablePdfScrollMode: true,
        messages: {
          close: 'Close',
          captureError: 'Unable to capture',
          pdfScroll: 'Scroll PDF',
          resumeSelection: 'Resume selection',
        },
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      files: ['content/overlay.js'],
    });
  })()`);

  await waitFor(
    () => readPageValue(`Boolean(document.getElementById('gplens-overlay-host'))`),
    { label: 'overlay host' },
  );
  const width = await readPageValue('window.innerWidth');
  const toggleX = 60;
  const toggleY = 26;
  await clickAt(toggleX, toggleY);

  await waitFor(
    () => readPageValue(`document.getElementById('gplens-overlay-host')?.hasAttribute('data-pdf-scroll-mode')`),
    { label: 'PDF scroll mode enabled' },
  );
  const passThrough = await readPageValue(
    `getComputedStyle(document.getElementById('gplens-overlay-host')).pointerEvents`,
  );
  if (passThrough !== 'none') {
    throw new Error(`PDF scroll mode did not pass pointer events through: ${passThrough}`);
  }

  const before = await captureVisibleTab();
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: Math.floor(width / 2),
    y: 400,
    deltaX: 0,
    deltaY: 680,
  });
  await sleep(700);
  let after = await captureVisibleTab();
  if (after === before) {
    await sleep(500);
    after = await captureVisibleTab();
  }
  const pdfScrolled = after !== before;
  if (!pdfScrolled) throw new Error('PDF content did not change in scroll mode');

  const overlayStillActive = await readPageValue(
    `Boolean(document.getElementById('gplens-overlay-host'))`,
  );
  if (!overlayStillActive) throw new Error('Overlay closed while scrolling the PDF');

  await clickAt(toggleX, toggleY);
  await waitFor(
    () => readPageValue(`!document.getElementById('gplens-overlay-host')?.hasAttribute('data-pdf-scroll-mode')`),
    { label: 'selection mode resumed' },
  );
  const selectionModePointerEvents = await readPageValue(
    `getComputedStyle(document.getElementById('gplens-overlay-host')).pointerEvents`,
  );
  if (selectionModePointerEvents === 'none') {
    throw new Error('Overlay did not resume intercepting pointer events');
  }

  await readPageValue(`window.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    composed: true,
  }))`);
  await waitFor(
    () => readPageValue(`!document.getElementById('gplens-overlay-host')`),
    { label: 'overlay cancellation' },
  );

  console.log(JSON.stringify({
    debuggerPermissionRequested: false,
    pdfScrolled,
    overlayStillActive,
    passThrough,
    selectionModePointerEvents,
    escapeClosedOverlay: true,
    verdict: 'PASS',
  }, null, 2));
} catch (error) {
  console.error('FAILED', String(error));
  process.exitCode = 1;
} finally {
  page?.close();
  worker?.close();
  browserClient?.close();
  try { browser.kill(); } catch { /* ignore */ }
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(pdfPath, { force: true }); } catch { /* ignore */ }
  await cleanupTestExtension(built.path);
}

process.exit(process.exitCode || 0);
