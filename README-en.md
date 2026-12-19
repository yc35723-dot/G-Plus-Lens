# G+Lens 
[繁體中文版](./README.md)
An extension for Brave, Edge, and other Chromium browsers that replicates Google Lens. Simply drag and select any area of a page to search the web with Google Lens. Requires Chromium 116 or higher.

<img width="1920" height="1080" alt="output" src="https://github.com/user-attachments/assets/0bf013b5-59ec-4295-9868-650d24ca3eef" />

## Download and Installation

1. Click Code → Download ZIP on this page, then extract the project folder.
2. Enter `chrome://extensions` in the address bar.
3. Turn on "Developer mode".
4. Click "Load unpacked" and select the extracted project folder.
5. Pin `G+Lens` to the toolbar.

## How to Use

| Method | Action |
|---|---|
| Toolbar | Click the extension icon |
| Context Menu | Right-click → Search with G+Lens |
| Shortcut | `Alt+Shift+S` (Press `Tab` once more to focus directly on the top-right search bar, then start typing to search) |

Once in selection mode, drag to select the area you want to search, and release the mouse to open the search results window. You can also use the Ask about this page search box in the top-right corner—enter your question and press Enter, and G+Lens will paste a full screenshot of the current viewport along with your input into Google's AI Mode to search for you.

## Settings

Right-click this extension on the toolbar and select "Options"
- **🟢 Enabled by default: Exit selection mode when closing the results window**: When enabled, closing the search results window returns you directly to the original webpage instead of staying on the selection page.
- **Shortcut**: Defaults to `Alt+Shift+S`, customizable
- **🟢 Enabled by default: Allow scrolling while selecting**: General webpages can be scrolled directly using the mouse wheel. Due to native browser limitations, scrolling while selecting is not possible when opening local PDF files. Workaround: A "Scroll PDF" button will appear on PDF pages. Clicking it pauses selection so the native PDF viewer can receive mouse wheel, trackpad, and scrollbar inputs. Click "Resume Selection" to resume selection. You will need to re-select the area after scrolling.
- **🔴 Disabled by default: Search in Incognito window**: When enabled, Google Lens will load and receive the selected image directly through the browser's built-in Incognito mode without passing through G+Lens Viewer. It will not carry over your regular browser's Google login status, though it will briefly pass through Google's reverse image search page at first.
  
## Comparison
- G+Lens: Can be triggered using a shortcut, allows scrolling the page with a mouse or trackpad, has a cleaner overall interface, responds quickly, and replicates almost all of Chrome's Google Lens features while optimizing its user logic.

https://github.com/user-attachments/assets/4c6c9519-55c9-4c68-8a5e-e11d06792943

- Chrome's Google Lens: Well... it's just average!


https://github.com/user-attachments/assets/c32537a5-1eba-4528-b851-dee770e36330
