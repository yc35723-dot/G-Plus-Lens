# G+Lens 
[English version](./README-en.md)
一個可在Brave、Edge等非Chrome的Chromium瀏覽器上，復刻Chrome的Google智慧鏡頭功能的瀏覽器擴充功能。需要 Chromium 116 以上版本。
<img width="1920" height="1080" alt="output" src="https://github.com/user-attachments/assets/0bf013b5-59ec-4295-9868-650d24ca3eef" />

## 下載與安裝

1. 在本頁點擊Code →Download ZIP後 解壓本專案資料夾
2. 網址列輸入chrome://extensions
3. 打開「開發人員模式」
4. 按「載入未封裝項目」，選擇本專案資料夾
5. 把 `G+Lens` 釘選到工具列

## 如何使用

| 方式 | 操作 |
|---|---|
| 工具列 | 點擊擴充功能圖示 |
| 右鍵選單 | 右鍵 → 用 G+Lens 搜尋 |
| 快捷鍵 | `Alt+Shift+S` |

進入框選模式後，拖曳框出要搜尋的範圍，放開滑鼠就會跳出搜尋結果視窗。

## 設定

在工具列上右鍵此擴充功能，選擇「選項」
- **🟢預設開啟 : 關閉結果視窗時一併結束框選**：開啟後，關掉搜尋結果視窗就直接回到原本的網頁，不會留在框選頁面
- **快捷鍵**：預設 `Alt+Shift+S`，可自行更改
- **🟢預設開啟 : 框選時允許捲動網頁**：一般網頁可直接使用滑鼠滾輪捲動。由於瀏覽器原生限制，在本機開啟PDF檔案時會無法在框選時捲動畫面。替代方案 : PDF 頁面會顯示「捲動 PDF」按鈕，按下後暫停框選，讓 PDF 閱讀器原生接收滾輪、觸控板與捲軸操作，再按「繼續框選」恢復框選。捲動後需重新選取範圍。
- **🔴預設關閉 : 使用無痕視窗搜尋**：(實驗性功能)開啟後，Google Lens 會直接透過瀏覽器內建無痕模式載入並接收框選圖片，不經過 G+Lens Viewer，不會沿用一般瀏覽器的 Google 登入狀態，但是一開始會先短暫經過Google的以圖搜圖頁面，這是目前我還在想辦法突破的限制


## G+Lens 不是 Google 官方產品。Google 與 Google 智慧鏡頭為 Google LLC 的商標。
