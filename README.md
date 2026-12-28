# G+Lens 
[English version](./README-en.md)
一個可在Brave、Edge等非Chrome的Chromium瀏覽器上，復刻Chrome的Google智慧鏡頭功能的瀏覽器擴充功能。需要 Chromium 116 以上版本。

<p align="center">
  <img width="75%" alt="output" src="https://github.com/user-attachments/assets/0bf013b5-59ec-4295-9868-650d24ca3eef" />
</p>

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

進入框選模式後，拖曳框出要搜尋的範圍，放開滑鼠就會跳出搜尋結果視窗。也可以使用畫面右上角的「詢問此網頁內容」搜尋框，輸入問題並按 Enter，G+Lens 會把目前視窗的完整截圖和你輸入的內容貼到Google的AI模式幫你進行詢問。

### 快捷搜尋

位於框選畫面右上角搜尋框左側，預設為以下幾個選項，可以自行更改
- 整體介面
<p align="center">
  <img width="75%" alt="image" src="https://github.com/user-attachments/assets/a9c28362-f59b-4c3a-bf42-ddba334023c2" />
</p>

- 快捷搜尋設定
<p align="center">
  <img width="49%" alt="image" src="https://github.com/user-attachments/assets/1f968f68-0de0-4341-be90-59b27e1e79c3" />
  <img width="49%" alt="image" src="https://github.com/user-attachments/assets/d84cf97b-5d0e-459e-b8fd-8dbbcc6aaf84" />
</p>

## 設定

在工具列上右鍵此擴充功能，選擇「選項」
- **快捷搜尋**：按「編輯快捷搜尋」可管理遮罩工具列上的按鈕（見上方「快捷搜尋」）。
- **搜尋列送出後**：可選擇「Google AI 模式」（預設，貼上整張可視畫面與問題）或「Google Lens」（沿用原本追問流程）。此設定只影響右上角搜尋框；快捷搜尋一律使用 AI 模式。
- **🟢預設開啟 : 關閉結果視窗時一併結束框選**：開啟後，關掉搜尋結果視窗就直接回到原本的網頁，不會留在框選頁面。
- **快捷鍵**：預設 `Alt+Shift+S`，可自行更改
- **🟢預設開啟 : 框選時允許捲動網頁**：一般網頁可直接使用滑鼠滾輪捲動。由於瀏覽器原生限制，在本機開啟PDF檔案時會無法在框選時捲動畫面。替代方案 : PDF 頁面會顯示「捲動 PDF」按鈕，按下後暫停框選，讓 PDF 閱讀器原生接收滾輪、觸控板與捲軸操作，再按「繼續框選」恢復框選。捲動後需重新選取範圍。
- **🔴預設關閉 : 使用無痕視窗搜尋**：開啟後，Google Lens 會直接透過瀏覽器內建無痕模式載入並接收框選圖片，不經過 G+Lens Viewer，不會沿用一般瀏覽器的 Google 登入狀態，但是一開始會先短暫經過Google的以圖搜圖頁面。
- 如下圖
<p align="center">
  <img width="75%" alt="image" src="https://github.com/user-attachments/assets/afd73c3a-6ff5-4293-8d8a-f7e416f41a62" />
</p>

## 比較
- G+Lens : 可使用快捷鍵叫出、用滑鼠或觸控板捲動頁面、快捷搜尋，並且整體介面較簡潔，反應快速，功能也幾乎完全復刻Chrome的Google智慧鏡頭還優化了其使用邏輯



https://github.com/user-attachments/assets/f888e07d-4824-496b-a563-1ff042a482fc





- Chrome的Google智慧鏡頭 : 

https://github.com/user-attachments/assets/c32537a5-1eba-4528-b851-dee770e36330
