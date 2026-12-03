# Settings GitHub Link Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an accessible, light/dark-theme-adaptive GitHub project link to the settings page.

**Architecture:** Add a semantic anchor after the keyboard shortcut section in the existing settings HTML. Render its visible label through the existing localization mechanism and use an inline decorative GitHub SVG with `fill="currentColor"` so it inherits the page's foreground color. Extend the existing settings E2E test to verify its URL, new-tab behavior, localized accessible text, and icon color in both color schemes.

**Tech Stack:** HTML, CSS, JavaScript, Chrome extension i18n JSON, Node.js CDP E2E tests.

## Global Constraints

- Repository URL: `https://github.com/yc35723-dot/G-Plus-Lens`.
- Use a semantic anchor styled consistently with existing settings buttons.
- Open the repository in a new tab.
- Use an inline GitHub mark SVG with `currentColor` and visible localized link text.
- Do not add assets, dependencies, settings, or unrelated behavior.

---

### Task 1: Add and verify the localized GitHub settings link

**Files:**
- Modify: `options/options.html`
- Modify: `options/options.css`
- Modify: `options/options.js`
- Modify: `_locales/en/messages.json`
- Modify: `_locales/zh_TW/messages.json`
- Modify: `tools/e2e-settings.mjs`

**Interfaces:**
- Consumes: Existing `text(key, fallback)` helper in `options/options.js`; existing CSS variables `--fg`, `--line`, and `--hover`.
- Produces: An anchor with id `github-project-link`, fixed repository URL, `target="_blank"`, `rel="noopener noreferrer"`, visible localized label, and an inline decorative SVG using `fill="currentColor"`.

- [x] **Step 1: Add a failing settings E2E assertion**

Add a check in `tools/e2e-settings.mjs` that locates `#github-project-link` and verifies:

```js
const link = document.querySelector('#github-project-link');
const icon = link?.querySelector('svg');
const checks = {
  href: link?.href === 'https://github.com/yc35723-dot/G-Plus-Lens',
  opensNewTab: link?.target === '_blank',
  safeRel: link?.relList.contains('noopener') && link?.relList.contains('noreferrer'),
  visibleLabel: Boolean(link?.textContent.trim()),
  decorativeIcon: icon?.getAttribute('aria-hidden') === 'true',
  iconTracksTextColor: icon && getComputedStyle(icon).fill === getComputedStyle(link).color,
};
```

Record a failure if any check is false. Also emulate light and dark color schemes with the existing CDP client and verify `iconTracksTextColor` remains true in both.

- [x] **Step 2: Run the focused settings E2E and confirm the new assertion fails**

Run: `node tools/e2e-settings.mjs --port 9511`

Expected: Existing checks pass; the new GitHub-link check fails because `#github-project-link` does not exist.

- [x] **Step 3: Add the semantic link and localized label**

After the keyboard shortcut section in `options/options.html`, add an anchor with `id="github-project-link"`, the approved GitHub URL, `target="_blank"`, and `rel="noopener noreferrer"`. Add a decorative inline SVG with `aria-hidden="true"` and `fill="currentColor"`, plus a span for the visible localized label.

Add the key `optionsGithubProject` to both locale JSON files, with the values `GitHub project` in English and `GitHub 專案` in Traditional Chinese. In `options/options.js`, set the link label using the existing `text()` helper and matching fallback.

- [x] **Step 4: Style the link using the existing settings button treatment**

In `options/options.css`, style `#github-project-link` as an inline-flex anchor using the existing foreground, border, and hover tokens. Preserve visible keyboard focus via the existing `button:focus-visible` rule extended to the link. Size the SVG consistently with the label and do not hardcode a separate light or dark icon fill.

- [x] **Step 5: Run focused E2E and syntax/JSON checks**

Run: `node tools/e2e-settings.mjs --port 9511`

Expected: All settings checks pass, including the link attributes and SVG fill matching the link's computed color in both light and dark schemes.

Run:

```powershell
node --check options/options.js
node --check tools/e2e-settings.mjs
node -e "const fs=require('node:fs'); for(const p of ['_locales/en/messages.json','_locales/zh_TW/messages.json']) JSON.parse(fs.readFileSync(p,'utf8')); console.log('JSON valid');"
```

Expected: No syntax errors and `JSON valid`.
