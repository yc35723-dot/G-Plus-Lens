# Early Google Page Query Submission Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fill and submit the page question as soon as the Google Lens follow-up field appears, without waiting for the Google tab's `complete` event.

**Architecture:** Register `content/lens-query.js` as a static content script at `document_start` on the existing Google hosts. The script asks the service worker for the pending query, observes the document for the follow-up field, and submits as soon as it appears. Keep the current `tabs.onUpdated` completion handler as a recovery path, coordinated with the early request so a query is claimed and submitted at most once.

**Tech Stack:** Manifest V3, Chrome extension service worker and content scripts, DOM `MutationObserver`, Node.js `node:test`, existing CDP-based E2E runner.

## Global Constraints

- Do not add extension permissions; use the existing Lens/Google host permissions.
- Keep Google verification and robot-check pages out of automatic submission.
- Preserve request IDs, existing safe submit-control/Enter behavior, timeout, and localized fallbacks.
- Do not change image upload timing or the search-result UI.
- A query may be claimed and submitted no more than once per result-page navigation.

---

### Task 1: Start page-query submission at document start

**Files:**
- Modify: `manifest.json`
- Modify: `background.js`
- Modify: `content/lens-query.js`
- Create: `test/lens-results-delayed.html`
- Create: `test/lens-query-bootstrap.test.mjs`
- Modify: `tools/e2e-page-query.mjs`
- Modify: `package.json`

**Interfaces:**
- The static content script requests `{ type: 'gplens:followup-ready' }` through `chrome.runtime.sendMessage`.
- The service worker replies with `{ config }`, where `config` is the current per-tab follow-up job plus the existing verification and localization settings, or `{ config: null }` when there is no eligible job.
- Both this message path and `handleFollowupResult` use the same per-tab claim mechanism; the existing completion handler injects the configured script only when the early content-script request has not claimed the job.

- [x] **Step 1: Add a manifest registration regression test**

Create `test/lens-query-bootstrap.test.mjs`:

```js
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));

test('page query content script starts on Google documents', () => {
  const entry = manifest.content_scripts?.find((script) =>
    script.js?.includes('content/lens-query.js'),
  );
  assert.ok(entry, 'lens-query.js must be registered as a content script');
  assert.equal(entry.run_at, 'document_start');
  assert.ok(entry.matches.includes('https://lens.google.com/*'));
  assert.ok(entry.matches.includes('https://www.google.com/*'));
});
```

Append this file to the existing `test:unit` command in `package.json`. Run:

```powershell
node --test test/lens-query-bootstrap.test.mjs
```

Expected: FAIL because the current manifest has no static content-script entry.

- [x] **Step 2: Add a delayed-field fixture and E2E regression case**

Create `test/lens-results-delayed.html` with a form whose follow-up field is
appended after page parsing. Reuse the accessible follow-up label and submit
counter pattern from `test/lens-results.html`. Add an E2E case in
`tools/e2e-page-query.mjs` that starts query handling before the field is
appended, then asserts the field receives the query and the form submits once
as soon as the field appears. Keep the existing standard submitter, Enter,
custom Search, verification, and unsupported-page cases unchanged.

Run:

```powershell
node tools/e2e-page-query.mjs --port 9638
```

Expected before implementation: the manifest test from Step 1 is the intended
red check. The delayed-field E2E case validates that the query handler acts
before the page's `load` event: hold a load-blocking image request with CDP
Fetch interception, add the follow-up field, assert one submission while the
request is still paused, then release the request.

- [x] **Step 3: Add a single-claim background message path**

Add `gplens:followup-ready` handling to `chrome.runtime.onMessage`. Require a
valid `sender.tab.id`, determine the existing `googleFollowupMode` from the tab
URL, consume the follow-up job once, and return the same config currently built
by `handleFollowupResult`. Coordinate this handler with `followupClaims` so the
message path and `tabs.onUpdated` recovery handler cannot both consume a job.
Build the localized messages and verification `allowSearch` value in one shared
config helper to keep both delivery paths consistent.

- [x] **Step 4: Register and initialize the early content script**

Add a `content_scripts` entry to `manifest.json` with:

```json
{
  "matches": ["https://lens.google.com/*", "https://www.google.com/*"],
  "js": ["content/lens-query.js"],
  "run_at": "document_start"
}
```

Refactor `content/lens-query.js` around one `startPageQuery(config)` entry
point. At document start, use
`globalThis.__GPLENS_PAGE_QUERY__` if the recovery handler supplied it;
otherwise request the job from the service worker and start the query logic
when a config is returned. If `document.documentElement` is not available yet,
wait for the root before installing the mutation observer. Preserve the
request-ID duplicate guard, timeout, verification message, and current submit
strategy. Start the field timeout after the document `load` event so injecting
earlier does not shorten the existing fallback window.

- [x] **Step 5: Run focused and full relevant validation**

Run:

```powershell
node --test test/lens-query-bootstrap.test.mjs
node tools/e2e-page-query.mjs --port 9638
npm run test:unit
node --check background.js
node --check content/lens-query.js
node --check tools/e2e-page-query.mjs
```

Expected: all tests and syntax checks pass; each supported fixture query is
submitted once, verification pages do not auto-submit, and the manifest
contains no new permissions. Parse `manifest.json` with `JSON.parse` as part of
the focused test.

## Manual Verification

Reload the unpacked extension, select a page region, enter a page question, and
confirm the question is submitted as soon as the follow-up field appears while
Google is still loading. Also confirm verification pages do not auto-submit.
