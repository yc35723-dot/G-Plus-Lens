import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  QUICK_SEARCH_KEY,
  QUICK_SEARCH_NAME_MAX,
  QUICK_SEARCH_PROMPT_MAX,
  buildQuickPrompt,
  getDefaultQuickSearches,
  newQuickSearchId,
  normalizeQuickSearch,
  normalizeQuickSearches,
  readQuickSearches,
  writeQuickSearches,
} from '../shared/quick-search.js';
import { readSettings, SETTINGS_KEY, writeSettings } from '../shared/settings.js';
import { INCLUDE } from '../tools/lib/ext.mjs';

const root = new URL('../', import.meta.url);
const promptSource = readFileSync(new URL('插件新功能UI設計/prompt.txt', root), 'utf8');

function promptBlock(full, startMarker, endMarker) {
  const from = full.indexOf(startMarker);
  assert.notEqual(from, -1, `missing ${startMarker}`);
  const body = full.slice(from + startMarker.length);
  const to = endMarker ? body.indexOf(endMarker) : -1;
  return (to >= 0 ? body.slice(0, to) : body).trim();
}

function withStorage(storage = {}, options = {}) {
  const calls = [];
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          calls.push(['get', key]);
          if (options.getDelay) await new Promise((resolve) => setTimeout(resolve, options.getDelay));
          if (options.failGet) throw new Error('storage unavailable');
          return { [key]: storage[key] };
        },
        async set(values) {
          calls.push(['set', Object.keys(values)]);
          if (options.failSet) throw new Error('quota exceeded');
          Object.assign(storage, values);
        },
      },
    },
  };
  return { storage, calls };
}

test('exports use the agreed storage key, limits and test bundle include', () => {
  assert.equal(QUICK_SEARCH_KEY, 'gplens:quickSearches');
  assert.equal(QUICK_SEARCH_NAME_MAX, 24);
  assert.equal(QUICK_SEARCH_PROMPT_MAX, 4000);
  assert.ok(INCLUDE.includes('quick-search'));
});

test('default quick searches use fixed ids, names, order and flags', () => {
  const zh = getDefaultQuickSearches('zh-TW');
  assert.deepEqual(zh.map((item) => item.id), ['extract', 'translate', 'summarize']);
  assert.deepEqual(zh.map((item) => item.name), ['提取', '翻譯', '總結']);
  assert.deepEqual(zh.map((item) => item.builtIn), [true, true, true]);
  assert.deepEqual(zh.map((item) => item.attachPageLink), [false, false, true]);
  assert.deepEqual(zh.map((item) => item.noScreenshot), [false, false, true]);
  assert.ok(zh.every((item) => item.prompt.length > 0));

  const en = getDefaultQuickSearches('en-US');
  assert.deepEqual(en.map((item) => item.name), ['Extract', 'Translate', 'Summarize']);
  assert.deepEqual(en.map((item) => item.id), ['extract', 'translate', 'summarize']);
  assert.deepEqual(en.map((item) => item.noScreenshot), [false, false, true]);
  assert.ok(en.every((item) => item.prompt.length > 0));
});

test('the armed full-page Enter hint is localized in Chinese and English', () => {
  const zh = JSON.parse(readFileSync(new URL('_locales/zh_TW/messages.json', root), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('_locales/en/messages.json', root), 'utf8'));
  assert.equal(zh.overlayQuickSearchEnterHint.message, 'Enter:整頁');
  assert.equal(en.overlayQuickSearchEnterHint.message, 'Enter: full page');
});

test('zh default prompts match the Chinese section of prompt.txt verbatim', () => {
  const section = promptSource.slice(promptSource.indexOf('[中文版]'), promptSource.indexOf('[english version]'));
  const zh = getDefaultQuickSearches('zh-Hant');
  const extract = promptBlock(section, '"提取"的提示詞:', '"翻譯"的提示詞:');
  const translate = promptBlock(section, '"翻譯"的提示詞:', '"總結"的提示詞:');
  const summarize = promptBlock(section, '"總結"的提示詞:', null);
  assert.equal(zh[0].prompt, extract.replace(/\r\n/g, '\n'));
  assert.equal(zh[1].prompt, translate.replace(/\r\n/g, '\n'));
  assert.equal(zh[2].prompt, summarize.replace(/\r\n/g, '\n'));
  assert.equal(zh[2].prompt, '總結這個網頁的重點');
});

test('en default prompts match the English section of prompt.txt verbatim', () => {
  const section = promptSource.slice(promptSource.indexOf('[english version]'));
  const en = getDefaultQuickSearches('en');
  const extract = promptBlock(section, '"Extract" Prompt:', '"Translate" Prompt:');
  const translate = promptBlock(section, '"Translate" Prompt:', '"Summarize" Prompt:');
  const summarize = promptBlock(section, '"Summarize" Prompt:', null);
  assert.equal(en[0].prompt, extract.replace(/\r\n/g, '\n'));
  assert.equal(en[1].prompt, translate.replace(/\r\n/g, '\n'));
  assert.equal(en[2].prompt, summarize.replace(/\r\n/g, '\n'));
  assert.equal(
    en[1].prompt,
    'Extract all text from the image and translate it into natural English, preserving the original layout. Wrap any code in Markdown code blocks (```) and translate comments only, keeping the code itself unchanged.',
  );
  assert.equal(en[2].prompt, 'Summarize this webpage');
  assert.ok(en[0].prompt.includes('[Output Rules]'));
});

test('editor heading and drag handle labels are localized without layout hints', () => {
  const messages = (locale) => JSON.parse(
    readFileSync(new URL(`_locales/${locale}/messages.json`, root), 'utf8'),
  );
  const zh = messages('zh_TW');
  const en = messages('en');
  assert.equal(zh.quickSearchTitle.message, '快捷搜尋設定');
  assert.equal(en.quickSearchTitle.message, 'Quick search settings');
  assert.equal(zh.quickSearchDragAria.message, '拖曳排序快捷搜尋');
  assert.equal(en.quickSearchDragAria.message, 'Reorder quick search');
  for (const locale of [zh, en]) {
    for (const key of ['quickSearchMoveUp', 'quickSearchMoveDown', 'quickSearchMoveUpAria', 'quickSearchMoveDownAria']) {
      assert.equal(locale[key], undefined);
    }
  }
});

test('normalizeQuickSearch trims, clamps lengths and discards invalid items', () => {
  const longName = '名'.repeat(40);
  const longPrompt = 'x'.repeat(5000);
  const item = normalizeQuickSearch({
    id: '  custom-1 ',
    name: `  ${longName}  `,
    prompt: `  ${longPrompt}  `,
    attachPageLink: 'yes',
    noScreenshot: 1,
    builtIn: true,
  });
  assert.equal(item.id, 'custom-1');
  assert.equal(item.name.length, 24);
  assert.equal(item.prompt.length, 4000);
  assert.equal(item.attachPageLink, false);
  assert.equal(item.noScreenshot, false);
  assert.equal(item.builtIn, false);

  assert.equal(normalizeQuickSearch(null), null);
  assert.equal(normalizeQuickSearch('text'), null);
  assert.equal(normalizeQuickSearch([]), null);
  assert.equal(normalizeQuickSearch({ name: '   ', prompt: 'ok' }), null);
  assert.equal(normalizeQuickSearch({ name: 'ok', prompt: ' \n ' }), null);
  assert.equal(normalizeQuickSearch({ name: 5, prompt: 'ok' }), null);
  assert.equal(normalizeQuickSearch({ id: '   ', name: '空 id', prompt: 'ok' }).id.startsWith('qs-'), true);
  assert.equal(newQuickSearchId().startsWith('qs-'), true);
});

test('builtIn is kept only for the three fixed ids', () => {
  const normalized = normalizeQuickSearches([
    { id: 'extract', name: 'E', prompt: 'p', builtIn: false },
    { id: 'translate', name: 'T', prompt: 'p', builtIn: true },
    { id: 'summarize', name: 'S', prompt: 'p', builtIn: true },
    { id: 'qs-custom', name: 'C', prompt: 'p', builtIn: true },
  ]);
  assert.deepEqual(normalized.map((item) => item.builtIn), [true, true, true, false]);

  // Duplicate ids: the first built-in wins, later custom duplicates get a fresh id.
  const dup = normalizeQuickSearches([
    { id: 'custom', name: 'A', prompt: 'p', builtIn: true },
    { id: 'custom', name: 'B', prompt: 'p', builtIn: true },
    { id: 'extract', name: 'E', prompt: 'p', builtIn: true },
    { id: 'extract', name: 'Fake', prompt: 'p', builtIn: true },
  ]);
  assert.equal(dup.length, 3);
  assert.equal(dup[0].id, 'custom');
  assert.notEqual(dup[1].id, dup[0].id);
  assert.equal(dup[1].name, 'B');
  assert.equal(dup[2].id, 'extract');
  assert.equal(dup[2].name, 'E');
});

test('normalizeQuickSearches keeps user order and duplicates names, drops junk', () => {
  const raw = [
    null,
    { id: 'x', name: '同名', prompt: '一' },
    { id: 'y', name: '同名', prompt: '二' },
    { id: 'z', name: '', prompt: '三' },
  ];
  const normalized = normalizeQuickSearches(raw, 'zh-TW');
  assert.deepEqual(normalized.map((item) => item.id), ['x', 'y']);
  assert.deepEqual(normalized.map((item) => item.name), ['同名', '同名']);
  assert.deepEqual(normalizeQuickSearches([], 'zh-TW'), []);
  assert.deepEqual(normalizeQuickSearches('oops', 'zh-TW'), getDefaultQuickSearches('zh-TW'));
});

test('readQuickSearches returns localized defaults when missing or not an array and keeps []', async () => {
  let env = withStorage({});
  assert.deepEqual(await readQuickSearches('zh-TW'), getDefaultQuickSearches('zh-TW'));
  assert.deepEqual(await readQuickSearches('en'), getDefaultQuickSearches('en'));

  env = withStorage({ [QUICK_SEARCH_KEY]: 'legacy' });
  assert.deepEqual(await readQuickSearches('zh-TW'), getDefaultQuickSearches('zh-TW'));

  env = withStorage({ [QUICK_SEARCH_KEY]: [] });
  assert.deepEqual(await readQuickSearches('zh-TW'), []);

  env = withStorage({ [QUICK_SEARCH_KEY]: [{ id: 'a', name: ' A ', prompt: ' P ', builtIn: true }] });
  assert.deepEqual(await readQuickSearches('zh-TW'), [
    { id: 'a', name: 'A', prompt: 'P', attachPageLink: false, noScreenshot: false, builtIn: false },
  ]);
  delete globalThis.chrome;
});

test('readQuickSearches surfaces storage errors', async () => {
  withStorage({}, { failGet: true });
  try {
    await assert.rejects(readQuickSearches('zh-TW'), /storage unavailable/);
  } finally {
    delete globalThis.chrome;
  }
});

test('writeQuickSearches serializes full-list writes without losing any update', async () => {
  const env = withStorage({}, { getDelay: 5 });
  try {
    const first = writeQuickSearches([{ id: 'a', name: 'A', prompt: '1' }]);
    const second = writeQuickSearches([
      { id: 'a', name: 'A', prompt: '1' },
      { id: 'b', name: 'B', prompt: '2' },
    ]);
    const third = writeQuickSearches([{ id: 'c', name: 'C', prompt: '3' }]);
    const [a, b, c] = await Promise.all([first, second, third]);
    assert.deepEqual(a.map((item) => item.id), ['a']);
    assert.deepEqual(b.map((item) => item.id), ['a', 'b']);
    assert.deepEqual(c.map((item) => item.id), ['c']);
    // The last call fully replaces the stored list, in call order.
    assert.deepEqual(env.storage[QUICK_SEARCH_KEY].map((item) => item.id), ['c']);
    // Full-list writes only replace gplens:quickSearches; each set happens in call order.
    assert.deepEqual(env.calls.map(([kind]) => kind), ['set', 'set', 'set']);
    assert.deepEqual(env.calls.map(([, keys]) => keys), [[QUICK_SEARCH_KEY], [QUICK_SEARCH_KEY], [QUICK_SEARCH_KEY]]);
  } finally {
    delete globalThis.chrome;
  }
});

test('writeQuickSearches rejects on storage failure and later writes still proceed', async () => {
  let fail = true;
  const storage = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) { return { [key]: storage[key] }; },
        async set(values) {
          if (fail) throw new Error('quota exceeded');
          Object.assign(storage, values);
        },
      },
    },
  };
  try {
    await assert.rejects(writeQuickSearches([{ id: 'a', name: 'A', prompt: '1' }]), /quota exceeded/);
    assert.equal(storage[QUICK_SEARCH_KEY], undefined);
    fail = false;
    const saved = await writeQuickSearches([{ id: 'b', name: 'B', prompt: '2' }]);
    assert.deepEqual(saved.map((item) => item.id), ['b']);
    assert.deepEqual(storage[QUICK_SEARCH_KEY].map((item) => item.id), ['b']);
  } finally {
    delete globalThis.chrome;
  }
});

test('quick search writes never touch gplens:settings', async () => {
  const env = withStorage({});
  try {
    await writeQuickSearches([]);
    assert.deepEqual(Object.keys(env.storage), [QUICK_SEARCH_KEY]);
    assert.equal(env.storage[SETTINGS_KEY], undefined);
  } finally {
    delete globalThis.chrome;
  }

  const settingsStorage = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) { return { [key]: settingsStorage[key] }; },
        async set(values) { Object.assign(settingsStorage, values); },
      },
    },
  };
  try {
    await writeSettings({ scrollDuringSelection: false });
    assert.equal(settingsStorage[QUICK_SEARCH_KEY], undefined);
    assert.equal((await readSettings()).scrollDuringSelection, false);
  } finally {
    delete globalThis.chrome;
  }
});

test('buildQuickPrompt prefixes the page URL on its own line only when enabled', () => {
  const item = { prompt: '  Summarize\nline 2  ', attachPageLink: false };
  assert.equal(buildQuickPrompt(item, 'https://example.com/a?b=1'), 'Summarize\nline 2');
  assert.equal(
    buildQuickPrompt({ ...item, attachPageLink: true }, 'https://example.com/a?b=1'),
    'https://example.com/a?b=1\nSummarize\nline 2',
  );
  assert.equal(buildQuickPrompt({ ...item, attachPageLink: true }, ''), 'Summarize\nline 2');
  assert.equal(buildQuickPrompt({ prompt: '   ' }, 'https://example.com'), '');
  assert.equal(buildQuickPrompt(null, 'https://example.com'), '');
});
