export const QUICK_SEARCH_KEY = 'gplens:quickSearches';

export const QUICK_SEARCH_NAME_MAX = 24;
export const QUICK_SEARCH_PROMPT_MAX = 4000;

const BUILT_IN_IDS = Object.freeze(['extract', 'translate', 'summarize']);

// Default prompts mirror 插件新功能UI設計/prompt.txt verbatim.
const ZH_PROMPTS = Object.freeze({
  extract: [
    '請直接提取或整理以下內容中的所有文字，嚴格依照原本的排版與格式輸出。',
    '【輸出規範】',
    '1. 程式碼：若包含程式碼，請使用 Markdown 程式碼區塊（```）完整且無誤地列出。',
    '2. 數理化公式：若包含數學、物理或化學公式及方程式，請使用 LaTeX 語法依照原格式精準排版。',
    '3. 零廢話原則：除了提取或整理後的內容外，嚴禁輸出任何開場白、結語、補充說明或註解。',
  ].join('\n'),
  translate: [
    '請直接提取圖片中的所有文字，並將其精準翻譯為繁體中文，嚴格依照原圖的排版與格式輸出。',
    '【輸出規範】',
    '1. 翻譯原則：將一般敘述文字翻譯為自然流暢的繁體中文，保持原有的換行、段落與列表結構。',
    '2. 程式碼與專有名詞：若圖中包含程式碼，請使用 Markdown 程式碼區塊（```）完整列出，且程式碼本體、變數與指令嚴禁翻譯（僅翻譯註解，若無註解則原樣保留）。',
    '3. 數理化公式：若圖中包含數學、物理或化學公式，請使用 LaTeX 語法依照原格式排版，公式與符號保持原樣不翻譯。',
    '4. 零廢話原則：除了翻譯後的圖片內容外，嚴禁輸出任何開場白、結語、補充說明或註解。',
  ].join('\n'),
  summarize: '總結這個網頁的重點',
});

const EN_PROMPTS = Object.freeze({
  extract: [
    'Directly extract or organize all text from the following content, strictly preserving the original layout and formatting.',
    '[Output Rules]',
    '1. Code: If code is present, list it completely and accurately using Markdown code blocks (```).',
    '2. Math/Science Formulas: If mathematical, physical, or chemical formulas or equations are present, format them accurately using LaTeX syntax according to the original layout.',
    '3. Zero Filler: Output only the extracted or organized content. Strictly refrain from adding any introductory remarks, concluding statements, additional explanations, or notes.',
  ].join('\n'),
  translate: 'Extract all text from the image and translate it into natural English, preserving the original layout. Wrap any code in Markdown code blocks (```) and translate comments only, keeping the code itself unchanged.',
  summarize: 'Summarize this webpage',
});

export function newQuickSearchId() {
  return `qs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function getDefaultQuickSearches(lang = 'en') {
  const chinese = /^zh/i.test(String(lang || ''));
  const prompts = chinese ? ZH_PROMPTS : EN_PROMPTS;
  const names = chinese
    ? { extract: '提取', translate: '翻譯', summarize: '總結' }
    : { extract: 'Extract', translate: 'Translate', summarize: 'Summarize' };
  return [
    {
      id: 'extract',
      name: names.extract,
      prompt: prompts.extract,
      attachPageLink: false,
      noScreenshot: false,
      builtIn: true,
    },
    {
      id: 'translate',
      name: names.translate,
      prompt: prompts.translate,
      attachPageLink: false,
      noScreenshot: false,
      builtIn: true,
    },
    {
      id: 'summarize',
      name: names.summarize,
      prompt: prompts.summarize,
      attachPageLink: true,
      noScreenshot: true,
      builtIn: true,
    },
  ];
}

function cleanId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, 80);
}

export function normalizeQuickSearch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.name !== 'string' || typeof raw.prompt !== 'string') return null;
  const name = raw.name.trim().slice(0, QUICK_SEARCH_NAME_MAX);
  const prompt = raw.prompt.trim().slice(0, QUICK_SEARCH_PROMPT_MAX);
  if (!name || !prompt) return null;
  const id = cleanId(raw.id) || newQuickSearchId();
  return {
    id,
    name,
    prompt,
    attachPageLink: raw.attachPageLink === true,
    noScreenshot: raw.noScreenshot === true,
    builtIn: BUILT_IN_IDS.includes(id),
  };
}

export function normalizeQuickSearches(raw, lang = 'en') {
  if (!Array.isArray(raw)) return getDefaultQuickSearches(lang);
  const usedIds = new Set();
  const result = [];
  for (const entry of raw) {
    const item = normalizeQuickSearch(entry);
    if (!item) continue;
    if (usedIds.has(item.id)) {
      // Built-in ids are fixed; a later duplicate cannot be the built-in entry.
      if (BUILT_IN_IDS.includes(item.id)) continue;
      item.id = newQuickSearchId();
    }
    usedIds.add(item.id);
    result.push(item);
  }
  return result;
}

export async function readQuickSearches(lang = 'en') {
  const stored = await chrome.storage.local.get(QUICK_SEARCH_KEY);
  const raw = stored?.[QUICK_SEARCH_KEY];
  if (!Array.isArray(raw)) return getDefaultQuickSearches(lang);
  return normalizeQuickSearches(raw, lang);
}

let quickSearchWriteQueue = Promise.resolve();

// Full-list writes are serialized in their own queue, separate from shared/settings.js.
export function writeQuickSearches(list) {
  const write = async () => {
    const next = normalizeQuickSearches(list);
    await chrome.storage.local.set({ [QUICK_SEARCH_KEY]: next });
    return next;
  };
  const pending = quickSearchWriteQueue.then(write, write);
  quickSearchWriteQueue = pending.then(() => undefined, () => undefined);
  return pending;
}

export function buildQuickPrompt(item, pageUrl) {
  const prompt = typeof item?.prompt === 'string' ? item.prompt.trim() : '';
  if (!prompt) return '';
  if (item.attachPageLink === true) {
    const url = typeof pageUrl === 'string' ? pageUrl.trim() : '';
    return url ? `${url}\n${prompt}` : prompt;
  }
  return prompt;
}
