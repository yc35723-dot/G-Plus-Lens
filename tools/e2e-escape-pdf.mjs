import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CDP, browserWsUrl, listTargets, parseArgs, sleep, waitFor } from './lib/cdp.mjs';
import { cleanupTestExtension, prepareTestExtension } from './lib/ext.mjs';

const opts = parseArgs(process.argv.slice(2));
const source = resolve(process.env.GPLENS_EXT || '.');
const outDir = resolve(opts.outDir || 'test/artifacts');
const pdfPath = join(outDir, 'escape-focus-fixture.pdf');
const fixture = `http://127.0.0.1:8471/artifacts/escape-focus-fixture.pdf`;
const profile = mkdtempSync(join(tmpdir(), 'gplens-escape-pdf-'));

function createPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>',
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
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

let browserClient = null;
let page = null;
let worker = null;

try {
  browserClient = await CDP.attach(await browserWsUrl(opts.port));
  const { id: extensionId } = await browserClient.send(
    'Extensions.loadUnpacked',
    { path: built.path },
  );
  await sleep(700);

  const { targetId } = await browserClient.send('Target.createTarget', { url: fixture });
  const target = await waitFor(async () => (
    await listTargets(opts.port)
  ).find((item) => item.id === targetId && item.type === 'page'), {
    label: 'PDF page target',
  });
  page = await CDP.attach(target.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await waitFor(() => page.evaluate('document.readyState === "complete"'), {
    label: 'PDF viewer document',
  });
  await sleep(700);

  const swTarget = await waitFor(async () => (
    await listTargets(opts.port)
  ).find((item) => item.type === 'service_worker' && item.url.includes(extensionId)), {
    label: 'extension service worker',
  });
  worker = await CDP.attach(swTarget.webSocketDebuggerUrl);
  await worker.send('Runtime.enable');

  const tabId = await worker.evaluate(`(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((item) => (item.url || '').includes('escape-focus-fixture.pdf'));
    if (!tab) throw new Error('PDF tab not found: ' + JSON.stringify(tabs.map((item) => item.url)));
    return tab.id;
  })()`);

  await page.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: 300, y: 300, button: 'left', clickCount: 1,
  });
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: 300, y: 300, button: 'left', clickCount: 1,
  });
  await sleep(200);
  const scrollBefore = await page.evaluate('window.scrollY');
  await page.evaluate('window.__GPLENS_PREVIOUS_FOCUS__ = document.activeElement');

  await worker.evaluate(`(async () => {
    await chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      func: (config) => { globalThis.__GPLENS_INIT__ = config; },
      args: [{
        shot: null,
        scrollDuringSelection: true,
        messages: { close: 'Close', captureError: 'Unable to capture' },
      }],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      files: ['content/overlay.js'],
    });
  })()`);

  await waitFor(
    () => page.evaluate(`Boolean(document.getElementById('gplens-overlay-host'))`),
    { label: 'overlay host' },
  );
  const overlayOwnsFocus = await page.evaluate(
    `document.activeElement?.id === 'gplens-overlay-host'`,
  );
  if (!overlayOwnsFocus) {
    throw new Error('G+Lens overlay did not take keyboard focus on the PDF page');
  }
  const scrollAfterFocus = await page.evaluate('window.scrollY');

  await page.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  });
  await waitFor(
    () => page.evaluate(`!document.getElementById('gplens-overlay-host')`),
    { label: 'overlay closed by Escape' },
  );
  const focusRestored = await page.evaluate(
    `document.activeElement === window.__GPLENS_PREVIOUS_FOCUS__`,
  );
  const scrollPreserved = scrollAfterFocus === scrollBefore;

  const result = {
    pageUrl: target.url,
    overlayOwnsFocus,
    escapeClosedOverlay: true,
    focusRestored,
    scrollPreserved,
    verdict: focusRestored && scrollPreserved ? 'PASS' : 'FAIL',
  };
  console.log(JSON.stringify(result, null, 2));
  writeFileSync(join(outDir, 'escape-pdf.json'), JSON.stringify(result, null, 2));
  if (!focusRestored || !scrollPreserved) process.exitCode = 1;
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
