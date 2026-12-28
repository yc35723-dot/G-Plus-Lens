# G+Lens 
[繁體中文版](./README.md)
An extension for Brave, Edge, and other Chromium browsers that replicates Google Lens. Simply drag and select any area of a page to search the web with Google Lens. Requires Chromium 116 or higher.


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

Once in selection mode, drag to select the area you want to search, and release the mouse to open the search results window. You can also use the "Ask about this page" search box in the top-right corner—enter your question and press Enter, and G+Lens will paste a full screenshot of the current viewport along with your input into Google's AI Mode to search for you.

### Quick Search

Located to the left of the search bar in the top-right corner of the selection screen. It comes with a few default presets that you can customize:
- Overall Interface
<p align="center">
  <img width="75%" alt="image" src="https://github.com/user-attachments/assets/a9c28362-f59b-4c3a-bf42-ddba334023c2" />
</p>

- Quick Search Settings
<p align="center">
  <img width="49%" alt="image" src="https://github.com/user-attachments/assets/1f968f68-0de0-4341-be90-59b27e1e79c3" />
  <img width="49%" alt="image" src="https://github.com/user-attachments/assets/d84cf97b-5d0e-459e-b8fd-8dbbcc6aaf84" />
</p>

## Settings

Right-click this extension on the toolbar and select "Options"
- **Quick Search**: Click "Edit Quick Search" to manage the buttons on the overlay toolbar (see "Quick Search" above).
- **After submitting from the search bar**: Choose between "Google AI Mode" (default, pastes the full visible viewport along with your question) or "Google Lens" (uses the standard follow-up search flow). This setting only affects the top-right search bar; Quick Search always uses AI Mode.
- **🟢 Enabled by default: Exit selection mode when closing the results window**: When enabled, closing the search results window returns you directly to the original webpage instead of staying on the selection page.
- **Shortcut**: Defaults to `Alt+Shift+S`, customizable
- **🟢 Enabled by default: Allow scrolling while selecting**: General webpages can be scrolled directly using the mouse wheel. Due to native browser limitations, scrolling while selecting is not possible when opening local PDF files. Workaround: A "Scroll PDF" button will appear on PDF pages. Clicking it pauses selection so the native PDF viewer can receive mouse wheel, trackpad, and scrollbar inputs. Click "Resume Selection" to resume selection. You will need to re-select the area after scrolling.
- **🔴 Disabled by default: Search in Incognito window**: When enabled, Google Lens will load and receive the selected image directly through the browser's built-in Incognito mode without passing through G+Lens Viewer. It will not carry over your regular browser's Google login status, though it will briefly pass through Google's reverse image search page at first.
- As shown below:
<p align="center">
  <img width="75%" alt="image" src="https://github.com/afd73c3a-6ff5-4293-8d8a-f7e416f41a62" />
</p>

## Comparison
- G+Lens: Can be triggered using a shortcut, allows scrolling the page with a mouse or trackpad, features Quick Search, has a cleaner overall interface, responds quickly, and replicates almost all of Chrome's Google Lens features while optimizing its user logic.

https://github.com/f888e07d-4824-496b-a563-1ff042a482fc

- Chrome's Google Lens: Well... it's just average!

https://github.com/c32537a5-1eba-4528-b851-dee770e36330
