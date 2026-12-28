# AGENTS.md — G+Lens 專案真實運作邏輯（以原始碼實讀為準）

> 本文件是後續修改此專案的**唯一事實依據**。所有敘述都對應到具體檔案與函式名稱，未經讀碼不得改寫。
> 專案版本：`manifest.json` / `package.json` 皆為 `0.5.0`；Manifest V3；`minimum_chrome_version: 116`。

---

## 0. 一句話架構

這是一個**純前端、無建置流程**的 Chromium 擴充功能（MV3，`type: module` service worker）：
用 `chrome.tabs.captureVisibleTab` 擷取可視畫面 → 在 content script 內以 Shadow DOM 畫遮罩框選 → service worker 用 `OffscreenCanvas` 裁切 → 開一個 `type: "popup"` 視窗載入 `viewer/viewer.html` → viewer 以**隱藏 multipart form POST** 把 PNG 送到 `https://lens.google.com/v3/upload?hl=…`，讓分頁自己導覽到 Google Lens 結果頁 → 再用 content script 自動把使用者的追問文字填入 Google Lens 的追問欄位並提交。

**2026-12-19 新增「Google AI 模式」搜尋列方案（預設）**：只有 overlay 右上角搜尋列（`gplens:page-query`）依設定 `pageQueryMode` 分流；框選區域搜尋（`finishSelection`）、右鍵圖片搜尋（`searchImage`）一律維持 Lens。`ai-mode` 時改開一般彈出視窗導覽到 `https://www.google.com/ai?hl=<lang>`（Google 會轉到 `/search?udm=50…` AI 模式頁），content script 把整張可視截圖用 `ClipboardEvent('paste')` 貼進 AI 模式輸入框、填入問題、派發 Enter，成功後網址變成帶 `q` 的 AI 模式結果頁；**有截圖的請求任何一步失敗都自動退回方案 2（Lens `openViewer` 同一張截圖與問題）**。

**2026-12-27 新增「快捷搜尋」（quick search）**：遮罩右上角工具列在搜尋列左側多出鉛筆編輯鈕與一排白色膠囊快捷鈕（預設 提取／翻譯／總結，提示詞逐字來自 `插件新功能UI設計/prompt.txt`）。清單存 `chrome.storage.local['gplens:quickSearches']`，未編輯前不寫入；由獨立擴充功能頁 `quick-search/quick-search.html` 編輯，設定頁與鉛筆鈕都可開啟。**快捷搜尋一律走 AI 模式**（不看 `pageQueryMode`）：`noScreenshot:true` 的項目點一下直接 `openAiQueryPopup(null, prompt)`；其餘先武裝再框選，`finishQuickSearch` 以 `cropShot` 裁出框選範圍後 `openAiQueryPopup(dataUrl, prompt)`。`attachPageLink:true` 時 `buildQuickPrompt` 產生「完整網址\n提示詞」。AI job 多了 `hasScreenshot:boolean`（無截圖時 `dataUrl:null`）：`startAiQuery` 的無截圖路徑完全跳過 `attachScreenshot`／`gplens:ai-claim`／paste，只填字送出；`fallbackAiToLens` 對無截圖 job 只清 job、**不退回 Lens、不關彈窗**。編輯頁配色跟隨作業系統深淺色（`@media (prefers-color-scheme: dark)`）。

沒有 npm 相依套件；`package.json` 只有 scripts 與 `engines.node >= 20`。所有 `tools/*.mjs` 都是 **Node 20+ 原生 CDP 測試工具**（`WebSocket`、`fetch`、`node:test`），不進擴充功能。

---

## 1. 檔案角色（每個檔案都實際讀過）

### 擴充功能執行期（會被載入瀏覽器的只有 `tools/lib/ext.mjs` 的 INCLUDE 清單）

| 檔案 | 角色 / 對外符號 |
|---|---|
| `manifest.json` | MV3 宣告。permissions：`activeTab`, `scripting`, `contextMenus`, `storage`。host_permissions：`*://lens.google.com/*`, `*://www.google.com/*`。`background.service_worker = background.js`（module）。`options_ui.page = options/options.html`（`open_in_tab: true`）。`action` 無 `default_popup`（所以 `chrome.action.onClicked` 會觸發）。`commands._execute_action` 預設 `Alt+Shift+S`。**唯一**的靜態 content_script：`content/lens-query.js`，`run_at: document_start`，matches 為兩個 Google host。**沒有** `web_accessible_resources`、**沒有** `incognito` 鍵、**沒有** `tabs` 權限、**沒有** `debugger` 權限（`tools/e2e-pdf-scroll-mode.mjs` 會斷言不得有 `debugger`）。 |
| `background.js` | service worker。全部流程的協調者。import：`shared/lens.js`, `shared/window.js`, `shared/geometry.js`, `shared/target.js`, `shared/pdf.js`, `shared/lens-query-url.js`, `shared/settings.js`。 |
| `content/overlay.js` | 框選遮罩。**經典 script（IIFE，不可用 import）**，由 `chrome.scripting.executeScript({files})` 動態注入。 |
| `content/lens-query.js` | Google 結果頁追問注入器。**同時**是 manifest 靜態 content script（`document_start`）**與** `handleFollowupResult()` 的動態注入目標。由 `runPageQuery(config)` 分流：`config.mode === 'ai'` → `startAiQuery(config)`（AI 模式貼圖/填字/送出/回報），否則 `startPageQuery(config)`（原 Lens 追問，未改）。 |
| `shared/lens-query-url.js` | `isGoogleAiModePage(url)`（`https` + `www.google.com` + `/ai` 或 `/search?udm=50`；排除 `/sorry`、`/recaptcha`）、`googleFollowupMode(url)` → `'search' \| 'manual' \| null`。 |
| `viewer/viewer.html` + `viewer/viewer.js` + `viewer/viewer.css` | 結果彈窗頁（extension page，`<script type="module">`）。`viewer.js` import `../shared/lens.js`。 |
| `options/options.html` + `options/options.js` + `options/options.css` | 設定頁。`options.js` import `../shared/settings.js`, `../shared/shortcut.js`。 |
| `shared/lens.js` | `normalizeLang(raw)`, `buildUploadUrl(lang)`, `submitImageForm({dataUrl, actionUrl, target='_self'})`。 |
| `shared/window.js` | `POPUP` 常數, `computePopupBounds(win)`。 |
| `shared/geometry.js` | `MIN_SELECTION`, `resolveBasis({...})`（**未被任何地方呼叫**）, `computeCrop({rect,basisW,basisH},{naturalWidth,naturalHeight})`。 |
| `shared/target.js` | `clipToViewport(box,vw,vh)`, `pickLargestImage(descriptors, srcUrl, vw, vh)`。 |
| `shared/pdf.js` | `isPdfUrl(url)`：只看 `new URL(url).pathname` 是否以 `.pdf` 結尾（大小寫不敏感）。 |
| `shared/settings.js` | `SETTINGS_KEY`, `PAGE_QUERY_MODES`（`['ai-mode','lens']`）, `DEFAULT_SETTINGS`（frozen；`pageQueryMode:'ai-mode'`）, `normalizeSettings(raw)`（只有明確 `'lens'` 保留，其餘→`'ai-mode'`）, `readSettings()`, `writeSettings(patch)`（內部 `settingsWriteQueue` 序列化）。 |
| `shared/shortcut.js` | `parseShortcut`, `formatShortcut`, `shortcutText`（**未被呼叫**）。 |
| `_locales/en/messages.json`, `_locales/zh_TW/messages.json` | i18n。`default_locale: en`。新增 key：`optionsPageQueryGroup/Label/Ai/Lens/Hint`（設定頁下拉選單）。程式端取字：background 用 `const t = (name) => chrome.i18n.getMessage(name) || name`；viewer/options 用 `text(key, fallback)`。 |
| `icons/icon{16,32,48,128}.png` | 由 `tools/make_icons.py`（Pillow）產生，藍底白框放大鏡。 |

### 測試與工具（Node 端，非擴充功能）

| 檔案 | 角色 |
|---|---|
| `test/settings.test.mjs` | 單元測試：預設值、legacy 補值、`writeSettings` 併發不互相覆蓋、storage 錯誤必須 reject（不可默默回預設值）。 |
| `test/pdf-url.test.mjs` | `isPdfUrl` 正/負例。 |
| `test/lens-query-url.test.mjs` | `googleFollowupMode` 四類判定。 |
| `test/lens-query-bootstrap.test.mjs` | 以 `node:vm` 跑 `content/lens-query.js`：manifest 註冊、document_start 請求 job、`documentElement` 不存在時先觀察 `document`、timeout 必須等 `load` 後才起算（斷言 `[12000, 0]`）。 |
| `test/fixture.html`, `pattern.html` | 手動/E2E 頁面（`pattern.html` 為 60×60 色塊棋盤，供像素比對）。 |
| `test/lens-results*.html`, `lens-no-results.html`, `lens-no-submit-control.html`, `lens-search-control.html` | 模擬 Google Lens 追問欄位的四種變體（標準 submit、延遲 hydration、無欄位、無 submit 控制、只有 `role=button` 的 Search）。 |
| `test/ai-fixture.html` | 模擬 Google AI 模式頁（`textarea#composer` placeholder「提出問題」、`button#send[aria-label=傳送]`；`paste` 監聽器讀 `clipboardData.files[0]`、`preventDefault`、加附件 `<img>` 與「已將『檔名』加入供參考的內容」文字；`keydown Enter` 計數並 `history.replaceState` 到 `/search?q=…&udm=50…`；`window.__aiFixture` 供斷言）。`?case=`（由 E2E 用字串替換 `__AI_SCENARIO__` 注入）：`ok` 正常、`nopaste` 不 preventDefault 也不加附件、`verify` 300ms 後 `replaceState('/sorry/index…')`、`button` Enter 被忽略只認 `#send` 點擊、`missing` 由 E2E 直接回無輸入框 HTML。 |
| `tools/lib/cdp.mjs` | 極簡 CDP client（`CDP.attach/send/evaluate`）、`parseArgs`、`sleep`、`waitFor`、`browserWsUrl`、`listTargets`。 |
| `tools/lib/ext.mjs` | `prepareTestExtension()`：複製 INCLUDE 到 `.test-build/` 並**注入 `<all_urls>` host 權限**（僅測試用）；`cleanupTestExtension()`。 |
| `tools/lib/compare.mjs` | `comparePixels()`：在頁面內用 canvas 比對 shot 與 crop，含 ±1px 鄰位偏移診斷。 |
| `tools/serve.mjs` | 靜態檔案伺服器，預設 root `test`、port `8471`。 |
| `tools/e2e-*.mjs`（9 支） | 真實瀏覽器 E2E：crop（1x/1.25x/1.5x/frozen）、cleanup、escape-pdf、pdf-scroll-mode、settings、popup-close、page-query、lens、**ai-query**（`e2e-ai-query.mjs`：以測試 popup 的 CDP `Fetch` 攔截 `https://www.google.com/*`，把 `/ai` 換成 `test/ai-fixture.html` 的 `?case=ok|nopaste|verify|button` 情境，驗 AI 成功、貼圖失敗退回 Lens、驗證頁退回 Lens、Enter 被忽略時按送出鈕、關閉 popup 取消）。 |
| `tools/test-all.mjs` | 依序 spawn 全部套件，判定 `exit 0` 且輸出含 `"verdict": "PASS"`。 |
| `tools/measure.mjs` | 量測用；**呼叫未定義的 `probe(tabId)`，目前不可用（死工具）**。 |
| `tools/make_icons.py` | 產生 icons。 |
| `docs/superpowers/{plans,specs}/…` | 歷史設計/計畫文件（GitHub 連結、early page query），非執行期程式。 |

---

## 2. 真實入口點（Entry Points）

1. **`background.js`（service worker 頂層）** — 模組載入即執行：
   `rebuildMenus()` 立即呼叫一次，並註冊 `chrome.runtime.onInstalled`、`chrome.runtime.onStartup` 各再呼叫一次。
2. **`chrome.action.onClicked`**（工具列點擊 / `_execute_action` 快捷鍵）→ `startFreeze(tab)`。
3. **`chrome.contextMenus.onClicked`** → `MENU_IMAGE` 走 `searchImage(tab, info)`（失敗 fallback 回 `startFreeze`）；`MENU_PAGE` 走 `startFreeze(tab)`。
4. **`chrome.runtime.onMessage`** — 處理 6 種訊息（`gplens:followup-ready`、`gplens:ai-done`、`gplens:ai-fallback`、`gplens:selection`、`gplens:page-query`、`gplens:cancel`，見 §5）。
5. **`chrome.tabs.onRemoved` / `chrome.tabs.onUpdated` / `chrome.windows.onRemoved`** — 清理與追問恢復路徑（`tabs.onRemoved` 同時清 `gplens:followup` 與 `gplens:ai`）。
6. **`content/lens-query.js`（manifest 靜態 content script，`document_start`）** — 在每個 `lens.google.com` / `www.google.com` 文件開頭主動向 SW 要 job。
7. **`content/overlay.js`** — 被注入後以 `globalThis.__GPLENS_INIT__` 取設定並自我啟動（無 INIT 或 host 已存在即直接 return）。
8. **`viewer/viewer.js`** — 模組頂層立即 `init()`。
9. **`options/options.js`** — 模組頂層 `applyStaticText(); init()`。
10. **測試入口**：`tools/test-all.mjs`、各 `tools/e2e-*.mjs`、`node --test test/*.mjs`。

---

## 3. 依賴圖（誰呼叫誰）

```
manifest.json
 ├─ service_worker ──► background.js
 │                     ├─ import shared/lens.js        (buildUploadUrl, normalizeLang, submitImageForm)
 │                     ├─ import shared/window.js      (computePopupBounds)
 │                     ├─ import shared/geometry.js    (computeCrop)
 │                     ├─ import shared/target.js      (pickLargestImage)
 │                     ├─ import shared/pdf.js         (isPdfUrl)
 │                     ├─ import shared/lens-query-url.js (googleFollowupMode, isGoogleAiModePage)
 │                     ├─ import shared/settings.js    (readSettings)
 │                     ├─ AI 模式：openAiQueryPopup → saveAiJob(gplens:ai) → tabs.update(https://www.google.com/ai?hl=)
 │                     ├─ executeScript(files: content/overlay.js)      + globalThis.__GPLENS_INIT__
 │                     ├─ executeScript(files: content/lens-query.js)   + globalThis.__GPLENS_PAGE_QUERY__
 │                     └─ executeScript(func: submitImageForm)          （僅無痕流程）
 ├─ content_scripts ─► content/lens-query.js  ──sendMessage──► background.js
 ├─ options_ui ──────► options/options.html → options/options.js
 │                     ├─ import shared/settings.js (readSettings, writeSettings)
 │                     └─ import shared/shortcut.js (formatShortcut)
 ├─ action（無 popup）
 └─ viewer（由 background 以 windows.create 開啟）
                       viewer/viewer.html → viewer/viewer.js
                        └─ import shared/lens.js (buildUploadUrl, normalizeLang, submitImageForm)
```

**通訊拓撲**：content script ⇄ service worker 走 `chrome.runtime.sendMessage` / `chrome.tabs.sendMessage`；service worker ⇄ 頁面走 `chrome.scripting.executeScript`（寫 `globalThis` 全域當握手）；跨頁面共享狀態一律走 `chrome.storage.session`（預設 TRUSTED_CONTEXTS，content script 讀不到，這是設計上的隔離）。

---

## 4. 核心資料流（逐條生命週期）

### A. 進入框選模式（工具列 / 右鍵 / 快捷鍵）
`startFreeze(tab)`（background.js）
1. 守門：`tab?.id` 必須是整數且 `isScriptable(tab.url)`（`/^(https?|file):/i`）。
2. `hasOverlay(tabId)`：用 `executeScript` 檢查 `document.getElementById('gplens-overlay-host')`；**例外時回傳 `true`（fail-closed，避免重複注入）**。
3. `readSettings()`：若 `searchInIncognito` 且 `chrome.extension.isAllowedIncognitoAccess()` 為 false → `guideIncognitoAccess()`（`chrome.runtime.openOptionsPage()`）後 **直接 return，不進框選**。
4. 截圖策略：`scrollDuringSelection === true` → `shot = null`（延後到選取完成才截）；`false` → `captureShot(tab)`（`chrome.tabs.captureVisibleTab(tab.windowId,{format:'png'})`），拿不到就 return。
5. `saveOverlay(tabId, shot)` 寫 `storage.session['gplens:overlays'][tabId] = {at, shot?}`。
6. 組 `init = { shot, scrollDuringSelection, enablePdfScrollMode: scrollDuringSelection && isPdfUrl(tab.url), messages:{close,captureError,askPage,queryError,pdfScroll,resumeSelection} }`。
7. 兩段注入：先 `executeScript(func: cfg => globalThis.__GPLENS_INIT__ = cfg, args:[init])`，再 `executeScript({files:['content/overlay.js']})`；失敗則 `dropOverlay(tabId)`。

### B. 框選 → 裁切 → 結果彈窗
`content/overlay.js`
- 建 `#gplens-overlay-host`（`all:initial;position:fixed;inset:0;z-index:2147483647`）+ **closed** shadow root；`rootEl.appendChild(host)`。
- `layout()`：`canvasSize = {innerWidth, innerHeight}`、`clip = {documentElement.clientWidth/clientHeight}`（扣掉捲軸）；shot `<img>` 尺寸設為 `canvasSize`。
- 拖曳狀態機 `drag.mode`：`'new'`（新框）、`'resize'`（8 個 handle，`ev.target.dataset.d`）、`'inside'`（點在框內，僅吞事件、不做移動）。
- `onPointerUp`：`'new'` → 立即 `search()`；`'resize'` → `RESIZE_DELAY=300ms` 去抖後 `search()`；`'inside'` → 不做任何事。若框已存在且尺寸 ≥ `MIN_SIZE`，**在框外按下滑鼠會 `finish(true)`（等於關閉遮罩）**。
- `search()` 送 `{type:'gplens:selection', rect:{x,y,w,h}(四捨五入), basis:{w:canvasSize.w,h:canvasSize.h}, scrollDuringSelection:allowScroll}`；失敗時把 `response.error` 或 `INIT.messages.captureError` 寫進 `.status`（`role=status`）。
- 遮罩**不會**因送出而關閉；要等 `gplens:close`、Esc、關閉鈕，或結果視窗關閉（設定開啟時）。

`finishSelection(tab, selection)`（background.js）
1. `source = scrollDuringSelection ? await captureCurrentView(tab) : (await readShot(tabId)) || (await captureShot(tab))`。
2. `captureCurrentView(tab)`：送 `{type:'gplens:capture-hide'}` → 必須回 `{ok:true}`（overlay 先設 `visibility:hidden`，等 **2 次 requestAnimationFrame** 才回覆）→ `captureShot` → `finally` 送 `{type:'gplens:capture-show'}` 還原。
3. `cropShot(source, rect, basis.w, basis.h)`：`decode()`（`fetch(dataURL)` → `blob` → `createImageBitmap`）→ `computeCrop()`（`sx=naturalWidth/basisW`, `sy=naturalHeight/basisH`，全部 `Math.round`，並夾在影像邊界內）→ `new OffscreenCanvas(w,h)`、`ctx.imageSmoothingEnabled=false`、`drawImage` → `convertToBlob({type:'image/png'})` → `blobToDataUrl()`（0x8000 分塊 `String.fromCharCode` + `btoa`）。
4. `openViewer(dataUrl)`，成功回 `{ok:true}`，否則 `{ok:false, error: t('overlayIncognitoUnavailable')}`。

### C. 圖片右鍵搜尋
`searchImage(tab, info)`（background.js）：`info.srcUrl` 不存在或 `frameId !== 0` → 退回 `startFreeze`。否則 `captureShot` → `executeScript` 掃 `document.images` 產生 `descriptors`（`src,currentSrc,naturalWidth,left,top,width,height,visible`；`visible` = `visibility!=='hidden' && display!=='none' && opacity>0`）+ `vw/vh` → `pickLargestImage()`（同 src、可見、`naturalWidth>0`、面積最大 → `clipToViewport`）→ 尺寸 < `MIN_SELECTION(12)` 或裁切失敗 → 退回 `startFreeze`，否則 `openViewer`。

### D. 頁面追問（Ask about this page）— 依 `pageQueryMode` 分流
1. overlay 的 `queryForm` submit → `onPageQuerySubmit()` → `{type:'gplens:page-query', query}`。
2. `finishPageQuery(tab, rawQuery)`：trim 後空字串回 `{ok:false,error:overlayQueryError}`；`readSettings()` → `captureCurrentView(tab)` 取得**整個可視畫面**（不裁切）→
   - `settings.pageQueryMode === 'ai-mode'`（預設，含舊資料缺欄位）→ `openAiQueryPopup(screenshot, query)`；回 true `{ok:true}`，false `{ok:false,error:t('overlayQueryError')}`（**不檢查無痕權限、不退回 Lens**）。
   - 否則（`'lens'`）→ `openViewer(screenshot, query)`（以下 D.2 步驟，原有行為）。
3. **AI 模式分支（`openAiQueryPopup(dataUrl, query)`，方案 1、預設）**：
   1. `withPopupStateLock` 內產生 `requestId`、`lang = normalizeLang(chrome.i18n.getUILanguage())`、`targetUrl = https://www.google.com/ai?hl=<lang>`。
   2. 重用：`gplens:popup` 指向的視窗若存在且 `!current.incognito` → 取其第一個 tab；**先 `removeAiJobsForWindow(windowId)`** 清掉該視窗舊 AI job，避免舊 job 被之後的導覽誤認領。
   3. 否則 `computePopupBounds(await chrome.windows.getLastFocused())` → `windows.create({url:'about:blank', type:'popup', focused:true, ...bounds, incognito:false})`（失敗去掉 left/top 重試）；拿不到 tabId 就 `windows.remove` 並回 false。
   4. `saveAiJob(tabId, {requestId, query, dataUrl, lang, windowId, createdAt, expiresAt: now+AI_JOB_TIMEOUT})` → `tabs.update(tabId,{url:targetUrl.href})` → 重用時 `windows.update({focused:true})` → 寫 `gplens:popup = {windowId, incognito:false, requestId}` → **`storage.session.remove(PENDING_KEY)`**（popup 可能剛才是 Lens viewer，舊 pending 必須丟掉）→ true。
   5. 任一步失敗 → `removeAiJobIfMatches(tabId, requestId)` → false（overlay 顯示 `overlayQueryError`）。
4. AI 模式頁載入後，`content/lens-query.js`（靜態 `document_start`）走同一條 `gplens:followup-ready`：`handleFollowupReady` 先 `peekAiJob(tabId)`，有 job 且 `isGoogleAiModePage(url)` → 回 `buildAiConfig(job)`（`mode:'ai'`、`query`、`dataUrl`、`requestId`、`fileName='screenshot.png'`、`composerTimeoutMs=15000`、`pasteTimeoutMs=3000`、`typeSettleMs=300`、`submitTimeoutMs=15000`）。頁面不是 AI 模式頁（例如被導到 `/sorry`）→ `fallbackAiToLens(tabId, requestId, 'unexpected-page')`。
5. `startAiQuery(config)`（content/lens-query.js）：`documentElement` 未就緒先觀察 `document`；`root.dataset.gplensAiQueryId === requestId` 則 return；`isVerificationPage()`（`/sorry`、`/recaptcha`）→ `fallback('verification-page')`；`isResultPage()`（`/search` 且 `udm=50` 且有 `q` 或 `vsrid`）→ `succeed()`；否則以 `MutationObserver(root,{attributes,childList,subtree})` + 150ms 輪詢 `findComposer()`（`textarea` / `[contenteditable=true]` / `[role=textbox]` 且 `isShown()`），超時 → `fallback('composer-timeout')`。
6. `proceed(composer)`：`attachScreenshot()` → 以 `DataTransfer` + `File(dataUrl→bytes, fileName)` 派發 `ClipboardEvent('paste',{clipboardData})`，並**驗證頁面確實收下**（`pageMentionsFile()` 出現檔名，或可見 `<img>` 數量增加）才回 true，逾時 `pasteTimeoutMs` → `fallback('paste-failed')`；`fillComposer()` 用原生 value setter / `textContent` + `input`/`change` 事件，回讀不符 → `fallback('type-failed')`；等 `typeSettleMs` 後 `pressEnter()`（keydown/keypress/keyup Enter）→ `watchUntilSubmitted()`。
7. `watchUntilSubmitted()`：`clickGraceMs = clamp(submitTimeoutMs/4, 150, 800)` 後若仍非結果頁，就 `findSendButton()`（label 符合 `^(傳送|送出|發送|发送|send|submit)$`）點一次（**只點一次**），之後每 250ms 檢查 `isResultPage()` → `succeed()` / `isVerificationPage()` → `fallback('verification-page')` / 逾時 `fallback('submit-timeout')`。
8. `succeed()` 送 `gplens:ai-done`；`fallback(reason)` 送 `gplens:ai-fallback`。兩者都 `finished=true` + `cleanup()`（清所有 timer 與 observer），且只會回報一次。
9. `gplens:ai-fallback` → `fallbackAiToLens()`：`takeAiJob()` 取出即刪 → `openViewer(job.dataUrl, job.query)`（**同一張截圖、同一個問題**走方案 2；會重用同一個 popup，並 `saveFollowupJob` 讓 Lens 結果頁自動填字）。若 `searchInIncognito` 為真且該視窗就是這次的 popup → 關掉它（改開無痕視窗）。
10. `gplens:ai-done` → 只 `removeAiJobIfMatches(tabId, requestId)`；**不關 popup**（讓使用者看 AI 模式結果），也不動 `gplens:popup`。
11. 關閉 popup → `windows.onRemoved` 先 `removeAiJobsForWindow(windowId)` 再依 `closeOverlayWithPopup` 收遮罩；**不會觸發 Lens fallback**。
12. `openViewer(dataUrl, pageQuery)`（非無痕，方案 2）：在 `withPopupStateLock` 內
   - 產生 `requestId = Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)`；
   - 寫 `storage.session['gplens:pending'] = { requestId, dataUrl, lang: normalizeLang(chrome.i18n.getUILanguage()), createdAt, query? }`；
   - 若 `storage.session['gplens:popup']` 指向一個**非無痕**且仍存在的視窗：`saveFollowupJob(tabs[0].id, pageQuery)` → `tabs.update(url = viewerUrl?r=Date.now())` → `windows.update({focused:true})` → 覆寫 `gplens:popup` 並 return true；
   - 否則 `computePopupBounds(await chrome.windows.getLastFocused())` → `chrome.windows.create({url: viewerUrl, type:'popup', focused:true, left, top, width, height, incognito:false})`（失敗則去掉 left/top 重試）→ `tabs.query({windowId})` 取 viewer tab → `saveFollowupJob(viewerTab.id, pageQuery)` → 寫 `gplens:popup = {windowId, incognito:false, requestId}`。
4. `viewer/viewer.js init()`：讀 `gplens:pending`；無 `dataUrl` → `showBlocked(viewerNoImage)`。設 `crop.src`、`status=viewerUploading` → `settle()`（2×rAF）→ `preflight()`（`fetch(buildUploadUrl(lang), {mode:'no-cors', credentials:'omit', cache:'no-store', redirect:'manual', signal})`，`PREFLIGHT_TIMEOUT=4000`；`navigator.onLine===false` 直接失敗）→ 失敗 `showFallback(viewerOffline)`；成功 `submitForm('_self')` 並起 `GUARD_DELAY=8000` 計時器。
5. `submitImageForm()`（shared/lens.js，被 executeScript 直接序列化執行，**因此不得引用模組作用域任何符號**）：把 dataURL base64 轉 `Uint8Array` → `new File([bytes],'crop.png',{type:mime})` → `DataTransfer` → 隱藏 `form(method=POST, enctype=multipart/form-data, action=https://lens.google.com/v3/upload?hl=xx, target=_self)`，欄位名 `encoded_image` → `form.submit()` → `setTimeout(remove,0)`。分頁因此導覽到 Google Lens。
6. 結果頁載入後**兩條互斥路徑**爭取同一個 job：
   - **早路徑**：`content/lens-query.js`（`document_start`）在沒有 `globalThis.__GPLENS_PAGE_QUERY__` 時，設 `__GPLENS_PAGE_QUERY_BOOTSTRAP__=true` 並 `chrome.runtime.sendMessage({type:'gplens:followup-ready'})`（Promise 形式）。
   - **恢復路徑**：`chrome.tabs.onUpdated`（`status==='complete'`）→ `handleFollowupResult(tabId, changeInfo.url || tab.url)` → 注入 `__GPLENS_PAGE_QUERY__` 再注入 `content/lens-query.js`。
   - 兩者都走 `claimFollowupJob(tabId, url, callback)`：先查記憶體 `followupClaims` Set，再 `googleFollowupMode(url)` 判定，再 `takeFollowupJob(tabId)`（**取出即刪除**，`expiresAt` 過期視為 null），最後 `buildFollowupConfig(job, mode)` → `{query, requestId, allowSearch: mode==='search', fallbackMessage, submitFallbackMessage, dismissLabel}`。
7. `startPageQuery(config)`（content/lens-query.js）：
   - `documentElement` 尚未存在 → 以 `MutationObserver(document,{childList:true})` 等根節點再遞迴呼叫。
   - `root.dataset.gplensPageQueryId === requestId` → 直接 return（同一次導覽不重跑）。
   - `allowSearch === false`（`/sorry`、`/recaptcha`）→ 立即 `showFallback()`，**不自動填寫**。
   - `pageReady = readyState==='complete'`；未完成就掛 `window load` once。timeout 在 load 之後才起算，`timeoutMs = clamp(Number(config.timeoutMs)||12000, 100, 20000)`。
   - `MutationObserver(root,{attributes,childList,subtree})` 持續 `attempt()`：`findFollowupField()` 找到就 `finish()` → `setFieldValue()` → `submitOnce()`；`submitOnce` 回 false 則 `showFallback(submitFallbackMessage)`。
   - `findFollowupField()`：掃 `input:not([type=hidden]), textarea, [contenteditable=true], [role=textbox]`，需 `isVisible()`（connected、非 disabled/readOnly、display/visibility、box>0）且 `hasFollowupLabel()`（placeholder/aria-label/title/data-placeholder/label[for] 文字需符合英「add|include|refine … search|query」或中「加入|新增|添加 … 搜尋|搜索」regex），且 input 型別僅限 `text`/`search`。
   - `setFieldValue()`：contenteditable 用 `textContent`；否則用 prototype 上的原生 `value` setter（繞過框架攔截）→ 派發 `InputEvent('input',{bubbles,composed,inputType:'insertText'})` + `Event('change')`。
   - `submitOnce()`：① form 內第一個可見 submit/image 控制項 → `click()`；② 依序在 `form` → `[role=search]` → 父 → 祖父 找 label 完全等於 `search|搜尋|搜索`（可帶 `google` 前綴）的可見 `button/[role=button]/input[type=button|image]` → `click()`；③ 都沒有 → 對欄位派發 `keydown Enter`（`cancelable:true`），回傳 `!dispatchEvent()`（即頁面是否 preventDefault 了）。
   - fallback 提示為固定在右下角的 `div[data-gplens-fallback]`（`role=status`、`aria-live=polite`），含「關閉提示」按鈕，同一頁只顯示一次。

### E. 無痕搜尋（`searchInIncognito === true`）
`openViewer` 在**未進入 popup lock 前**直接 `return openIncognitoLens(dataUrl, pageQuery)`：
1. `isIncognitoAccessAllowed()` 為 false → `guideIncognitoAccess()`，回 false（overlay 顯示 `overlayIncognitoUnavailable`，**不會退回一般視窗**）。
2. 重用：`gplens:popup` 指向的視窗若 `current.incognito` → 取其第一個 tab、`tabs.update(about:blank)`、`windows.update(focused)`。
3. 否則 `chrome.windows.create({url:'about:blank', type:'popup', focused:true, width/height/left/top(計算值), incognito:true})`（計算 bounds 失敗則只帶 width/height 重試）。
4. 寫 `gplens:popup = {windowId, incognito:true}`（**無 requestId、不寫 `gplens:pending`**）。
5. `saveFollowupJob(tabId, pageQuery)` → `tabs.update(lensUrl = https://lens.google.com/?hl=xx)` → `waitForGoogleSearchPage(tabId)`（`LENS_PAGE_TIMEOUT=20000`；成功條件：`status==='complete'` 且 `isGoogleSearchPage(url)`；若導到非 `about:blank`/`chrome://newtab/` 的其它頁面則 reject）→ `executeScript(func: submitImageForm, args:[{dataUrl, actionUrl: buildUploadUrl(lang)}])`。
6. 任一錯誤 → `removeFollowupJob(tabId)` + `closeIncognitoWindow(windowId)`（移除視窗並清 `gplens:popup`）→ 回 false。

### F. 結果視窗關閉與清理
`chrome.windows.onRemoved` → `withPopupStateLock(...)`：
1. 讀 `gplens:pending` + `gplens:popup`；`popup.windowId !== windowId` → 回 false（不動任何東西）。
2. `pendingMatchesPopup`：`popup.requestId ? pending.requestId===popup.requestId : !pending.requestId`。
3. 先刪 `gplens:popup`；**只有** `!popup.incognito && pendingMatchesPopup` 才一併刪 `gplens:pending`。
4. 若是本次關閉的 popup：`readSettings().closeOverlayWithPopup` 為 true → `closeAllOverlays()`（對每個 overlay tabId 執行 `closeOverlay()`）。
5. `closeOverlay(tabId)`：先 `tabs.sendMessage({type:'gplens:close'})`；失敗才 `executeScript` 直接 `remove()` host；最後一定 `dropOverlay(tabId)`。

其他清理：`chrome.tabs.onRemoved` → `removeFollowupJob(tabId)` + `dropOverlay(tabId)`；overlay 自己 `finish(notify=true)` 時送 `{type:'gplens:cancel'}` → 背景只 `dropOverlay`。

### G. 設定頁
`options.js`：`readSettings()` 填三個 checkbox（`closeOverlayWithPopup`、`scrollDuringSelection`、`searchInIncognito`）→ 每個 `change` 走 `saveSetting(toggle, patch, key)`：`writeSettings(patch)` 成功則以回傳值回寫 checkbox 並 `flashSaved()`（`SAVED_DURATION=1500ms`），失敗則把 checkbox 還原成 `!requested` 並 `showSettingsError()`。`refreshIncognitoAccess()` 在開關開啟時才檢查並顯示權限提示；`refreshShortcut()` 用 `chrome.commands.getAll()` 找 `_execute_action`，`renderShortcut()` 產生 `<kbd>`；按鈕開啟 `chrome://extensions/shortcuts` 與 `chrome://extensions/?id=<id>`。`window focus` 與 `visibilitychange` 會重刷快捷鍵與無痕權限。

---

## 5. 狀態、鎖與訊息合約

### Storage（全部經 `chrome.storage`）

| 區域 | key | 形狀 | 寫入者 / 讀取者 |
|---|---|---|---|
| `local` | `gplens:settings` | `{closeOverlayWithPopup:true, scrollDuringSelection:true, searchInIncognito:false, pageQueryMode:'ai-mode'}`（缺欄位由 `normalizeSettings` 補預設；**首次開啟設定頁前不會寫入**，e2e 有斷言） | `writeSettings`（options）/ `readSettings`（background, options） |
| `session` | `gplens:overlays` | `{ [tabId]: { at, shot? } }`；`shot` 是 PNG dataURL，僅在 `scrollDuringSelection===false` 時存在 | background `readOverlays/saveOverlay/dropOverlay` |
| `session` | `gplens:shots` | 舊版 key，`readOverlays()` 會一次性搬移到 `gplens:overlays` 並刪除 | background |
| `session` | `gplens:pending` | `{requestId, dataUrl, lang, createdAt, query?}` | background `openViewer` 寫；viewer 讀；`windows.onRemoved` 刪 |
| `session` | `gplens:popup` | `{windowId, incognito:boolean, requestId?}`（無痕流程沒有 requestId） | background 寫/刪；e2e 讀 |
| `session` | `gplens:followup` | `{ [tabId]: {query, requestId, expiresAt} }`，`expiresAt = now + FOLLOWUP_JOB_TIMEOUT(60000)` | background `saveFollowupJob/takeFollowupJob/removeFollowupJob` |
| `session` | `gplens:ai` | `{ [tabId]: {requestId, query, dataUrl, lang, windowId, createdAt, expiresAt} }`，`expiresAt = now + AI_JOB_TIMEOUT(60000)`。**以 AI 模式分頁的 tabId 為鍵**（分頁導覽到 `/search?udm=50` 後 tabId 不變） | background `saveAiJob/peekAiJob/takeAiJob/removeAiJob/removeAiJobIfMatches/removeAiJobsForWindow`；e2e 讀 |

### 併發鎖
- `withPopupStateLock(cb)`：`popupStateQueue` Promise 鏈，序列化「建立/重用結果視窗」與「`windows.onRemoved` 清理」。**無痕路徑不受此鎖保護**。
- `shared/settings.js` 的 `settingsWriteQueue`：`writeSettings` 一律 read-modify-write 串行，避免兩個 toggle 同時改寫互吞（`test/settings.test.mjs` 有專門測試）。
- `followupClaims`（記憶體 `Set<tabId>`）：`claimFollowupJob` 期間的互斥旗標；真正的單次保證來自 `takeFollowupJob` 的「取出即刪」。
- `withAiJobLock(cb)`：`aiJobQueue` Promise 鏈，序列化 `gplens:ai` 的 read-modify-write（`saveAiJob/removeAiJob/removeAiJobIfMatches/removeAiJobsForWindow/takeAiJob`），避免同時兩次 AI 請求互吞。
- `root.dataset.gplensPageQueryId` / `root.dataset.gplensAiQueryId`：同一 requestId 在該文件只處理一次（兩條流程各自獨立）。

### Message 合約

| 方向 | type | payload | 回應 |
|---|---|---|---|
| overlay → background | `gplens:selection` | `{rect:{x,y,w,h}, basis:{w,h}, scrollDuringSelection}` | `{ok:true}` 或 `{ok:false,error}`（catch 時 error 為 `overlayCaptureError`） |
| overlay → background | `gplens:page-query` | `{query:string}` | `{ok:true}` 或 `{ok:false,error}`（catch 時 `overlayQueryError`） |
| overlay → background | `gplens:cancel` | — | `{ok:true}` |
| background → overlay | `gplens:close` | — | overlay `finish(false)` 後 `{ok:true}` |
| background → overlay | `gplens:capture-hide` | — | `{ok:true}`（隱藏後 2×rAF 才回）；host 已不存在回 `{ok:false}` |
| background → overlay | `gplens:capture-show` | — | `{ok:true}` |
| lens-query → background | `gplens:followup-ready` | — | `{config}` 或 `{config:null}`；錯誤時 `{config:null, error}`。**要求 `sender.frameId === 0` 且 `sender.tab.id` 為整數**，否則 `{config:null}`。有 `gplens:ai` job → 回 `buildAiConfig(job)`（`mode:'ai'`）；頁面不是 AI 模式頁則先 `fallbackAiToLens` 再回 `{config:null}` |
| lens-query → background | `gplens:ai-done` | `{requestId}` | `{ok:true, removed}`：只清掉 requestId 相符的 AI job（`removeAiJobIfMatches`），不動 `gplens:popup`（視窗留著顯示結果） |
| lens-query → background | `gplens:ai-fallback` | `{requestId, reason}` | `{ok:true, fellBack}`：`fallbackAiToLens()` 以**同一張截圖與問題**改走 `openViewer`（方案 2）；job 已被取走或 requestId 不符則 `fellBack:false` |
| background → 頁面 | `executeScript(func)` | `globalThis.__GPLENS_INIT__` / `__GPLENS_PAGE_QUERY__` | 注入後立即刪除該全域 |
| background → 頁面 | `executeScript(files:['content/overlay.js' \| 'content/lens-query.js'])` | — | — |

`chrome.runtime.onMessage` 對未知 type 一律回 `false`（不回應）。

---

## 6. 邊界條件與錯誤處理（實讀行為）

- **無法注入的頁面**：`isScriptable()` 只放行 `http/https/file`；`chrome://`、Web Store 等一律靜默不做。
- **`hasOverlay` 失敗即視為已存在**（fail-closed），避免疊兩層遮罩。
- **截圖失敗**：`captureShot` 內部 try/catch 回 `null`；凍結模式下 `startFreeze` 直接放棄；滾動模式下延後到 `captureCurrentView`，失敗會 reject 並由 `gplens:selection` 的 catch 轉成 `overlayCaptureError` 顯示在遮罩上。
- **`capture-hide` 未確認**：`captureCurrentView` 直接 throw（避免把遮罩本身截進圖）。
- **`decode()` 失敗**（dataURL 壞掉）回 `null` → `cropShot` 回 `null` → `finishSelection` throw → 遮罩顯示錯誤。
- **`gplens:page-query` 空字串**：trim 後為空 → `{ok:false, error: overlayQueryError}`（不開視窗）。
- **AI 模式分支（`ai-mode`；舊資料缺 `pageQueryMode` 也正規化為 `ai-mode`）**：不檢查無痕權限、不受 `searchInIncognito` 影響（一律 `incognito:false`）；`windows.create` / `tabs.update` / `saveAiJob` 失敗 → `removeAiJobIfMatches` + 回 false → overlay 顯示 `overlayQueryError`。
- **AI 模式 job 生命周期**：`gplens:ai[tabId]` 由 `openAiQueryPopup` 寫入（`expiresAt=createdAt+60000`）；`peekAiJob` 過期即 `removeAiJob` 回 null；`gplens:ai-done` 只 `removeAiJobIfMatches(tabId, requestId)`（保留 popup 顯示結果）；`gplens:ai-fallback` → `fallbackAiToLens()` `takeAiJob`（取出即刪）→ `openViewer(job.dataUrl, job.query)`；重用同視窗的新 AI 請求先 `removeAiJobsForWindow(windowId)` 清掉舊 job；`tabs.onRemoved` 與 `windows.onRemoved` 也會清 `gplens:ai`。重複的 `ai-done`/`ai-fallback` 因 job 已被刪除而為 no-op（`removed:false` / `fellBack:false`）。
- **AI 模式頁判定（`isGoogleAiModePage` / `isResultPage`）**：只認 `https://www.google.com/ai`（可帶 `?hl=`）與 `https://www.google.com/search?…udm=50`（結果頁需再有 `q` 或 `vsrid`）；頁面一旦變成 `/sorry`、`/recaptcha` → `isVerificationPage()` → `fallback('verification-page')` → 退回 Lens；`lens-query.js` 的 `startAiQuery` 只對 `mode:'ai'` 生效，Lens 流程完全不變。
- **AI 模式貼圖驗證（`attachScreenshot`）**：`composer.dispatchEvent(new ClipboardEvent('paste',{clipboardData: transfer}))` 後必須在 `pasteTimeoutMs` 內觀察到 `document.body.innerText` 含 `fileName`（`screenshot.png`）或可見 `<img>` 數量增加，才認定頁面收下；否則 `fallback('paste-failed')`（**不會**把沒收下的貼圖當成功）。
- **AI 模式送出驗證（`watchUntilSubmitted`）**：`typeSettleMs` 後 `pressEnter()` 派發 `keydown/keypress/keyup` Enter；`clickGraceMs`（150–800ms）後仍非結果頁才 `findSendButton()` 找 `aria-label`/值/文字符合 `^(傳送|送出|發送|发送|send|submit)$` 的可見按鈕並 `click()` 一次；之後每 250ms 直到 `submitTimeoutMs`（15s）：`isResultPage()` → `succeed()`、`isVerificationPage()` → `fallback('verification-page')`、逾時 → `fallback('submit-timeout')`。`composer` 在貼圖/填字後消失或不可見 → `fallback('composer-lost')`。
- **無痕未授權**：`startFreeze` 直接開設定頁；`openViewer` 回 false → 遮罩顯示 `overlayIncognitoUnavailable`；**設計上不 fallback 到一般視窗**。
- **Google 驗證頁**（`/sorry`、`/recaptcha`）：`googleFollowupMode` 回 `'manual'` → `allowSearch:false` → 只顯示手動輸入提示。
- **Lens 首頁**（`lens.google.com/` 且無 `vsrid`）：`googleFollowupMode` 回 `null`，不注入任何追問邏輯。
- **找不到追問欄位**：load 後 `timeoutMs`（預設 12s）到期 → `showFallback(lensQueryFallback)`。
- **找到欄位但無提交控制**：`submitOnce` 改派發 Enter；若頁面沒攔（回 false）→ `showFallback(lensQuerySubmitFallback)`。
- **`viewer` 無 pending**：`showBlocked(viewerNoImage)`，只給「關閉」。
- **`viewer` 離線/預檢失敗**：`showFallback(viewerOffline)`，提供「重試」與「在新分頁開啟」（後者 `submitForm('_blank')` 後 `window.close()`）。
- **`windows.create` 失敗**：先移除 `left/top` 重試（背景放置）；仍失敗則 throw 或回 false。
- **`chrome.storage.session` 例外**：`windows.onRemoved` 的 catch 直接回 false（註解寫「worker 重啟會重置」——實務上 session storage 在 worker 重啟後仍存在，註解不精確但行為安全）。
- **設定讀寫失敗**：`readSettings` **不吞錯**（會 reject），options 顯示 `optionsSettingsError`；background 的 `shouldCloseOverlays` 失敗時預設 `closeOverlays = true`。

---

## 7. 寫死的參數（改動前必查）

| 位置 | 值 |
|---|---|
| `manifest.json` | `version 0.4.0`、`minimum_chrome_version 116`、`Alt+Shift+S`、host 僅 `lens.google.com` / `www.google.com` |
| `background.js` | `MIN_SELECTION=12`、`LENS_PAGE_TIMEOUT=20000`、`FOLLOWUP_JOB_TIMEOUT=60000`、`AI_KEY='gplens:ai'`、`AI_MODE_PATH='https://www.google.com/ai'`、`AI_QUERY_FILE_NAME='screenshot.png'`、`AI_JOB_TIMEOUT=60000`、`AI_COMPOSER_TIMEOUT=15000`、`AI_PASTE_TIMEOUT=3000`、`AI_TYPE_SETTLE=300`、`AI_SUBMIT_TIMEOUT=15000`、`HOST_ID='gplens-overlay-host'`、`VIEWER_PATH='viewer/viewer.html'`、`MENU_PAGE='gplens-page'`、`MENU_IMAGE='gplens-image'`、上傳頁 `https://lens.google.com/`、`blobToDataUrl` chunk `0x8000`、`isGoogleSearchPage` 白名單（`https` + `lens.google.com` / `www.google.com`） |
| `content/overlay.js` | `MIN_SIZE=12`、`RESIZE_DELAY=300`、`z-index:2147483647`、`scrollKeys`（Space/PageUp/PageDown/Home/End/四方向鍵）、封閉式 shadow root、8 向 handle |
| `content/lens-query.js` | Lens：`timeoutMs` 預設 `12000`、夾在 `100..20000`、`data-gplens-fallback`、label regex（英/中）、`#dadce0`/`#202124`/`#1a73e8` 等固定配色。AI：`composerTimeoutMs` 15000（夾 100..120000）、`pasteTimeoutMs` 3000（夾 100..60000）、`typeSettleMs` 300（夾 0..10000）、`submitTimeoutMs` 15000（夾 200..120000）、`clickGraceMs = min(800, max(150, floor(submitTimeoutMs/4)))`、`isShown` 需 `display!=='none' && visibility!=='hidden' && opacity!==0` 且 box>0、`findComposer` 掃 `textarea, [contenteditable="true"], [role="textbox"]`、`findSendButton` label regex `^(?:傳送\|送出\|發送\|发送\|send\|submit)$`、`data-gplens-ai-query-id` |
| `viewer/viewer.js` | `PREFLIGHT_TIMEOUT=4000`、`GUARD_DELAY=8000` |
| `options/options.js` | `SHORTCUT_COMMAND='_execute_action'`、`SHORTCUTS_PAGE='chrome://extensions/shortcuts'`、`SAVED_DURATION=1500` |
| `shared/window.js` | `widthRatio .3`、`minWidth 360`、`maxWidth 560`、`heightRatio .85`、`minHeight 420`、`edgeMargin 16`、`minWidthSlack 24`、預設 base `1280×800` |
| `shared/lens.js` | 語言 fallback `'en'`、上傳路徑 `/v3/upload`、檔名 `crop.png`、欄位名 `encoded_image`、`target='_self'` |
| `shared/settings.js` | 三個預設值（true / true / false）、`pageQueryMode` 預設 `'ai-mode'`（`PAGE_QUERY_MODES=['ai-mode','lens']`；`normalizeSettings` 只保留明確 `'lens'`，其餘→`'ai-mode'`）、`gplens:settings` |
| `tools/lib/cdp.mjs` | Brave 預設路徑 `C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`、port `9411`、fixture `http://127.0.0.1:8471/fixture.html`、`--force-device-scale-factor`、`--window-size=1280,900` |
| `tools/test-all.mjs` | port `9511`（`GPLENS_PORT` 可覆寫） |
| `tools/serve.mjs` | root `test`、port `8471` |
| `tools/e2e-crop.mjs` | `SELECT={x:137,y:96,w:402,h:268}`、`--scale 1/1.25/1.5`、`--frozen` |

---

## 8. 陷阱與脆弱點（已由讀碼確認，修改時必看）

1. **`viewer.js` 的 8 秒保底計時器是死碼**：`submitForm()` 第一行就 `submitted = true`，`setTimeout` 內的 `if (!submitted)` 永遠不成立，`viewerFallback` 實際上只會在 `showFallback` 被別處呼叫時出現（目前只有 preflight 失敗走 `viewerOffline`）。
2. **未使用的程式碼**（勿誤以為有作用）：
   - `shared/geometry.js` 的 `resolveBasis()`、匯出的 `MIN_SELECTION`（background 自己另訂了同名常數）。
   - `shared/shortcut.js` 的 `shortcutText()`（options 用 `formatShortcut`）。
   - `viewer/viewer.html` 的 `<iframe id="preview">` 完全沒有被 `viewer.js` 引用。
3. **`tools/measure.mjs` 目前不可用**：它在 service worker 裡 `evaluate('probe(tabId)')`，但整個專案沒有任何 `probe` 定義。
4. **`tools/test-all.mjs` 的 unit 套件漏了 `test/lens-query-bootstrap.test.mjs`**，而 `package.json` 的 `test:unit` 有包含；兩者不一致。
5. **`executeScript(func: ...)` 的函式必須自帶全部邏輯**：`submitImageForm` 能被直接序列化就是因為它不引用模組作用域；新增任何 `func` 時不可捕獲外部變數（要用 `args`）。
6. **content script 不能用 ES import**：`content/overlay.js`、`content/lens-query.js` 都是 IIFE；`shared/*` 只能給 background（module SW）、viewer、options 用。
7. **`storage.session` 預設只對 trusted context 開放**：content script 讀不到 `gplens:pending`/`gplens:popup`，因此「跨環境」只能靠 `globalThis` 握手 + executeScript。
8. **`storage.session` 有容量上限（約 10MB）**，而 `gplens:pending.dataUrl` 是整張可視畫面或裁切的 base64 PNG，高解析/大畫面時有超限風險。
9. **`captureVisibleTab` 需要 `activeTab` 或對該 URL 的 host 權限，且必須是當前視窗的 active tab**；沒有 `tabs` 權限，`tab.url` 的可用性依 host 權限而定（`isScriptable` 就是為此把關）。
10. **`activeTab` 只在使用者手勢（action/context menu/快捷鍵）後有效**；任何自動觸發（例如未來新增的排程行為）都不會有這個授權。
11. **`hasOverlay` 的 fail-closed**：注入腳本錯誤時會回 `true`，導致「按了沒反應」；排查時要看 service worker console。
12. **無痕流程不寫 `gplens:pending`**，所以 `viewer` 不參與；若 `gplens:popup` 殘留為 `incognito:true`，之後的一般搜尋會因為 `current.incognito` 為真而**重建新視窗**（不會誤用無痕視窗），這是刻意設計。
13. **`googleFollowupMode` 是唯一注入閘門**：Google 若改網域（例如地區網域 `google.com.tw`）或改路徑，追問功能會靜默失效（回 `null`，不報錯）。
14. **`lens-query.js` 的欄位辨識靠 placeholder/aria-label 的英中 regex**：Google 改字串（例如「Add more to your search」→ 新文案）就會退化成 fallback 提示。`submitOnce` 的第 ② 步只接受 label **完全等於** `search|搜尋|搜索` 的按鈕，稍微改字就抓不到。
15. **`isPdfUrl` 只認 pathname 以 `.pdf` 結尾**：`?file=x.pdf`、Google Docs 匯出的 PDF 不會被判定為 PDF，因此不會出現「捲動 PDF」按鈕。
16. **凍結模式（`scrollDuringSelection:false`）下，框選完成後點框外會直接關閉整個遮罩**（`finish(true)`），不是「重新框選」。
17. **`'inside'` 拖曳沒有實作移動**：在已存在的框內拖曳只會吞事件，框不會位移。
18. **`overlay` 的 `clip`（`clientWidth/Height`，不含捲軸）與 `basis`（`innerWidth/Height`，含捲軸）不同**：框選右緣永遠搆不到捲軸條那一小條；`computeCrop` 的縮放比是以 `basis` 為分母，`tools/e2e-crop.mjs` 的 `compareRect` 也用同一個比值，所以像素比對才會是 0 差異。
19. **`rebuildMenus()` 在每次 worker 啟動都 `removeAll()` 再 `create()`**，`onInstalled`/`onStartup` 又各一次，屬 fire-and-forget，理論上有重複建立競態。
20. **測試用的 manifest 與正式不同**：`tools/lib/ext.mjs` 會加 `<all_urls>`，**不要**以此推論正式版有廣泛 host 權限。
21. **E2E 依賴 `--enable-unsafe-extension-debugging` + CDP `Extensions.loadUnpacked`**（Chrome 116+ 才有），且預設瀏覽器是 Brave 的寫死路徑；換瀏覽器要設 `GPLENS_BROWSER`。
22. **`tools/serve.mjs` 的路徑淨化很寬鬆**（`normalize` + 去掉前導 `../`），僅供本機測試，不可當正式伺服器。
23. **`viewer` 的 POST 會導覽掉整個 viewer 文件**：一旦送出，`viewer.js` 的 UI 就不存在了；重試/在新分頁開啟只對「preflight 失敗」或「POST 沒導覽」的情況有意義。
24. **`gplens:followup-ready` 只接受 `frameId === 0`**：Google 若把追問欄位放進 iframe，早路徑不會生效，只能靠 `tabs.onUpdated` 的恢復路徑（但恢復路徑注入的也是主 frame）。
25. **`claimFollowupJob` 的 callback 對早路徑是同步回傳**，對恢復路徑是 async 注入；兩者共用同一份 `buildFollowupConfig`，改訊息文案時只需改 `_locales` + 該函式。

---

## 9. 測試地圖（跑什麼、驗什麼）

- `npm run test:unit` → `test/settings.test.mjs`、`pdf-url.test.mjs`、`lens-query-url.test.mjs`、`lens-query-bootstrap.test.mjs`。
- `npm test` → `tools/test-all.mjs`：unit（**少一支 bootstrap**）＋ crop 1x/1.25x/1.5x/frozen ＋ cleanup ＋ escape PDF ＋ PDF scroll mode ＋ settings ＋ popup-close ＋ page-query ＋ lens。
- 每支 E2E 都會：`prepareTestExtension()` 建 `.test-build/` → spawn 瀏覽器（tmp profile、`--remote-debugging-port`）→ 以 CDP 載入擴充 → 從 service worker 內 `chrome.*` 驅動 → 寫 `test/artifacts/*.json|png` → 清 profile 與 `.test-build/`。
- 判定方式：`e2e-crop` 要求 `geometryOk && diffPixels===0`；`page-query`/`settings`/`popup-close` 逐項 `record()` 後輸出 `verdict`；`test-all` 以 `"verdict": "PASS"` 正則判定。
- `tools/serve.mjs` 需先啟動（`npm run serve`，`http://127.0.0.1:8471/fixture.html`），E2E 預設打這個 origin。

---

## 10. 修改守則（給後續 Agent）

1. 改任何流程前，先確認它落在 §4 的哪一條資料流，並檢查 §5 的 storage/message 合約是否需要同步。
2. 不要新增權限（`docs/superpowers/plans/2026-12-19-early-page-query.md` 的 Global Constraints 明確要求）；`host_permissions` 僅限兩個 Google host。
3. 新增 `executeScript(func)` 時保持函式自帶閉包（只能靠 `args` 傳值）。
4. content script 維持 IIFE 形式，不得引入 `import`。
5. 修改 `viewer`/`options`/`background` 的共用邏輯，優先改 `shared/*`，三端共用。
6. 改 UI 文案時同步 `_locales/en` 與 `_locales/zh_TW`，並確認 `chrome.i18n.getMessage` 的 key 存在（缺 key 會退回程式內 fallback 字串）。
7. 動到裁切/座標時，必跑 `node tools/e2e-crop.mjs --scale 1|1.25|1.5` 與 `--frozen`（要求 0 像素差）。
8. 動到追問注入時，必跑 `node tools/e2e-page-query.mjs`（涵蓋延遲 hydration、驗證頁、無欄位、無 submit、自訂 Search、Enter 派發）。
9. 動到結果視窗生命週期時，必跑 `node tools/e2e-popup-close.mjs` 與 `node tools/e2e-cleanup.mjs`（後者驗證 DOM/`<style>`/scroll 完全復原、`gplens:overlays` 清空）。
10. 動到設定時，必跑 `node tools/e2e-settings.mjs` 與 `npm run test:unit`（後者含併發寫入與錯誤必須外拋的斷言）。
