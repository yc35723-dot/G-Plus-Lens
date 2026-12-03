# Settings GitHub Link Design

## Goal

Add a clear link from the G+Lens settings page to the project repository:
https://github.com/yc35723-dot/G-Plus-Lens

## Design

Place a GitHub link button at the bottom of the settings page, after the keyboard
shortcut section. Use an inline GitHub mark SVG next to visible localized link
text. The SVG uses `currentColor`, so it inherits the existing foreground
colors and adapts automatically to the page's light and dark themes. Open the
repository in a new tab.

Use a semantic anchor styled consistently with the existing settings buttons.
Keep visible text so the link has an accessible name without relying on the
decorative SVG.

## Scope

- Add the link markup and minimal styling to the settings page.
- Add localized link text in English and Traditional Chinese.
- Add a focused settings-page regression check for the URL, new-tab behavior,
  visible label, and theme-adaptive icon color.

No new assets, dependencies, settings, or changes to extension behavior.
