import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
const queryScript = await readFile(new URL('../content/lens-query.js', import.meta.url), 'utf8');

test('page query content script starts on Google documents', () => {
  const entry = manifest.content_scripts?.find((script) =>
    script.js?.includes('content/lens-query.js'),
  );
  assert.ok(entry, 'lens-query.js must be registered as a content script');
  assert.equal(entry.run_at, 'document_start');
  assert.ok(entry.matches.includes('https://lens.google.com/*'));
  assert.ok(entry.matches.includes('https://www.google.com/*'));
});

test('document-start script requests and starts a pending page query', async () => {
  const messages = [];
  const observed = [];
  const root = { dataset: {}, querySelectorAll: () => [] };
  class MutationObserverStub {
    observe(target, options) {
      observed.push({ target, options });
    }

    disconnect() {}
  }

  runInNewContext(queryScript, {
    document: {
      documentElement: root,
      readyState: 'complete',
      querySelectorAll: () => [],
    },
    chrome: {
      runtime: {
        sendMessage(message) {
          messages.push(message);
          return Promise.resolve({
            config: { query: 'question', requestId: 'request-1', allowSearch: true },
          });
        },
      },
    },
    MutationObserver: MutationObserverStub,
    setTimeout: () => 1,
    clearTimeout: () => {},
    console,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'gplens:followup-ready');
  assert.equal(observed[0].target, root);
});

test('document-start script waits for the document root before observing fields', async () => {
  const observed = [];
  const observers = [];
  const document = { documentElement: null, readyState: 'complete', querySelectorAll: () => [] };
  class MutationObserverStub {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }

    observe(target, options) {
      observed.push({ target, options });
    }

    disconnect() {}
  }

  runInNewContext(queryScript, {
    document,
    chrome: {
      runtime: {
        sendMessage: () => Promise.resolve({
          config: { query: 'question', requestId: 'request-2', allowSearch: true },
        }),
      },
    },
    MutationObserver: MutationObserverStub,
    setTimeout: () => 1,
    clearTimeout: () => {},
    console,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observed[0].target, document);

  const root = { dataset: {}, querySelectorAll: () => [] };
  document.documentElement = root;
  observers[0].callback();

  assert.equal(observed[1].target, root);
});

test('field timeout starts after the document load event', async () => {
  let loadListener;
  const timerDelays = [];
  const root = { dataset: {}, querySelectorAll: () => [] };
  class MutationObserverStub {
    observe() {}
    disconnect() {}
  }

  runInNewContext(queryScript, {
    document: {
      documentElement: root,
      readyState: 'interactive',
      querySelectorAll: () => [],
    },
    window: {
      addEventListener: (type, listener) => {
        if (type === 'load') loadListener = listener;
      },
      removeEventListener: () => {},
    },
    chrome: {
      runtime: {
        sendMessage: () => Promise.resolve({
          config: { query: 'question', requestId: 'request-3', allowSearch: true },
        }),
      },
    },
    MutationObserver: MutationObserverStub,
    setTimeout: (callback, delay) => {
      timerDelays.push(delay);
      return timerDelays.length;
    },
    clearTimeout: () => {},
    console,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timerDelays.length, 0);

  loadListener();
  assert.deepEqual(timerDelays, [12000, 0]);
});

test('AI Mode configs run the AI flow once instead of the Lens follow-up flow', async () => {
  const messages = [];
  const observed = [];
  const root = { dataset: {}, querySelectorAll: () => [] };
  class MutationObserverStub {
    observe(target, options) {
      observed.push({ target, options });
    }

    disconnect() {}
  }
  const timers = [];
  runInNewContext(queryScript, {
    document: {
      documentElement: root,
      readyState: 'complete',
      querySelectorAll: () => [],
    },
    chrome: {
      runtime: {
        sendMessage(message) {
          messages.push(message);
          return Promise.resolve({
            config: {
              mode: 'ai',
              query: 'what is this',
              dataUrl: 'data:image/png;base64,AAAA',
              requestId: 'ai-request-1',
              composerTimeoutMs: 100,
            },
          });
        },
      },
    },
    MutationObserver: MutationObserverStub,
    setTimeout: (fn, delay) => {
      timers.push(delay);
      return timers.length;
    },
    clearTimeout: () => {},
    performance: { now: () => 1000 },
    console,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'gplens:followup-ready');
  assert.equal(root.dataset.gplensAiQueryId, 'ai-request-1');
  assert.equal(root.dataset.gplensPageQueryId, undefined);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].target, root);
  assert.equal(observed[0].options.attributes, true);
  assert.equal(observed[0].options.childList, true);
  assert.equal(observed[0].options.subtree, true);
  assert.ok(timers.includes(150));
});
