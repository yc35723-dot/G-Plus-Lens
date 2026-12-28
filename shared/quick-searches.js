export const QUICK_SEARCHES_KEY = 'gplens:quick-searches';

const ZH_PROMPTS = Object.freeze({
  extract:
    '請直接提取或整理以下內容中的所有文字，嚴格依照原本的排版與格式輸出。\n' +
    '【輸出規範】\n' +
    '1. 程式碼：若包含程式碼，請使用 Markdown 程式碼區塊（```）完整且無誤地列出。\n' +
    '2. 數理化公式：若包含數學、物理或化學公式及方程式，請使用 LaTeX 語法依照原格式精準排版。\n' +
    '3. 零廢話原則：除了提取或整理後的內容外，嚴禁輸出任何開場白、結語、補充說明或註解。',
  translate:
    '請直接提取圖片中的所有文字，並將其精準翻譯為繁體中文，嚴格依照原圖的排版與格式輸出。\n' +
    '【輸出規範】\n' +
    '1. 翻譯原則：將一般敘述文字翻譯為自然流暢的繁體中文，保持原有的換行、段落與列表結構。\n' +
    '2. 程式碼與專有名詞：若圖中包含程式碼，請使用 Markdown 程式碼區塊（```）完整列出，且程式碼本體、變數與指令嚴禁翻譯（僅翻譯註解，若無註解則原樣保留）。\n' +
    '3. 數理化公式：若圖中包含數學、物理或化學公式，請使用 LaTeX 語法依照原格式排版，公式與符號保持原樣不翻譯。\n' +
    '4. 零廢話原則：除了翻譯後的圖片內容外，嚴禁輸出任何開場白、結語、補充說明或註解。',
  summarize:
    '請直接讀取並總結以上網頁連結的核心內容，使用繁體中文輸出。\n' +
    '【輸出規範】\n' +
    '1. 核心結論：第一句話直接用粗體點出該網頁最核心的主旨或結論（限 1～2 句）。\n' +
    '2. 重點條列：以條列式（Bullet points）提取關鍵資訊、數據、步驟或論點，每點保持精簡、不重複。\n' +
    '3. 技術與公式保護：若網頁包含重要程式碼、指令或數理化公式，請分別使用 Markdown 程式碼區塊（```）與 LaTeX 語法原樣保留，嚴禁擅自翻譯程式碼本體。\n' +
    '4. 零廢話原則：嚴禁輸出任何開場白（如「好的，這篇網頁主要在講...」）、結語或無關的推測，若無法讀取該連結則直接回覆「無法讀取網頁內容」。',
});

const EN_PROMPTS = Object.freeze({
  extract:
    'Directly extract or organize all text from the following content, strictly preserving the original layout and formatting.\n' +
    '[Output Rules]\n' +
    '1. Code: If code is present, list it completely and accurately using Markdown code blocks (```).\n' +
    '2. Math/Science Formulas: If mathematical, physical, or chemical formulas or equations are present, format them accurately using LaTeX syntax according to the original layout.\n' +
    '3. Zero Filler: Output only the extracted or organized content. Strictly refrain from adding any introductory remarks, concluding statements, additional explanations, or notes.',
  translate:
    'Directly extract all text from the image and accurately translate it into English, strictly preserving the original layout and formatting.\n' +
    '[Output Rules]\n' +
    '1. Translation Principle: Translate general narrative text into natural, fluent English while maintaining the original line breaks, paragraphs, and list structures.\n' +
    '2. Code & Proper Nouns: If code is present in the image, list it completely using Markdown code blocks (```). Do not translate the code itself, variables, or commands (only translate comments; if there are no comments, keep it completely as is).\n' +
    '3. Math/Science Formulas: If mathematical, physical, or chemical formulas are present, format them using LaTeX syntax according to the original layout, keeping all formulas and symbols untranslated.\n' +
    '4. Zero Filler: Output only the translated content from the image. Strictly refrain from adding any introductory remarks, concluding statements, additional explanations, or notes.',
  summarize:
    'Directly read and summarize the core content of the  webpage link, outputting in English.\n' +
    '[Output Rules]\n' +
    '1. Core Conclusion: State the main theme or conclusion of the webpage directly in **bold** in the very first sentence (limit to 1–2 sentences).\n' +
    '2. Key Takeaways: Extract key information, data, steps, or arguments using bullet points. Keep each point concise and non-repetitive.\n' +
    '3. Code & Formula Preservation: If the webpage contains important code, commands, or math/science formulas, preserve them verbatim using Markdown code blocks (```) and LaTeX syntax respectively. Strictly do not translate the code itself.\n' +
    '4. Zero Filler: Strictly refrain from adding any introductory remarks (e.g., "Sure, this webpage is mainly about..."), concluding statements, or irrelevant speculation. If the link cannot be accessed, reply directly with "無法讀取網頁內容" (Unable to read webpage content).',
});

function uiLanguage() {
  try {
    return chrome?.i18n?.getUILanguage?.() || 'en';
  } catch {
    return 'en';
  }
}

export function newQuickSearchId() {
  return `quick-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function defaultQuickSearches(language = uiLanguage()) {
  const chinese = /^zh/i.test(String(language || ''));
  const prompts = chinese ? ZH_PROMPTS : EN_PROMPTS;
  const names = chinese
    ? { extract: '提取', translate: '翻譯', summarize: '總結' }
    : { extract: 'Extract', translate: 'Translate', summarize: 'Summarize' };
  return [
    {
      id: 'builtin-extract',
      name: names.extract,
      prompt: prompts.extract,
      includeUrl: false,
      noScreenshot: false,
      builtin: true,
    },
    {
      id: 'builtin-translate',
      name: names.translate,
      prompt: prompts.translate,
      includeUrl: false,
      noScreenshot: false,
      builtin: true,
    },
    {
      id: 'builtin-summarize',
      name: names.summarize,
      prompt: prompts.summarize,
      includeUrl: true,
      noScreenshot: true,
      builtin: true,
    },
  ];
}

export function normalizeQuickSearches(raw) {
  if (!Array.isArray(raw)) return [];
  const usedIds = new Set();
  const result = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim() : '';
    if (!name || !prompt) continue;
    let id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : newQuickSearchId();
    if (usedIds.has(id)) id = newQuickSearchId();
    usedIds.add(id);
    result.push({
      id,
      name,
      prompt,
      includeUrl: entry.includeUrl === true,
      noScreenshot: entry.noScreenshot === true,
      builtin: entry.builtin === true,
    });
  }
  return result;
}

export function buildQuickQuery(item, pageUrl) {
  const prompt = typeof item?.prompt === 'string' ? item.prompt.trim() : '';
  if (!prompt) return '';
  const url = typeof pageUrl === 'string' ? pageUrl.trim() : '';
  if (item.includeUrl && url) return `${url}\n${prompt}`;
  return prompt;
}

export async function readQuickSearches() {
  const stored = await chrome.storage.local.get(QUICK_SEARCHES_KEY);
  const raw = stored[QUICK_SEARCHES_KEY];
  if (!Array.isArray(raw)) return defaultQuickSearches();
  return normalizeQuickSearches(raw);
}

let quickWriteQueue = Promise.resolve();

export function writeQuickSearches(list) {
  const write = async () => {
    const normalized = normalizeQuickSearches(list);
    await chrome.storage.local.set({ [QUICK_SEARCHES_KEY]: normalized });
    return normalized;
  };
  const pending = quickWriteQueue.then(write, write);
  quickWriteQueue = pending.then(() => undefined, () => undefined);
  return pending;
}
