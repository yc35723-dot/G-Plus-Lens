# Early Google Page Query Submission Design

## Goal

Submit the user's page-question text as soon as the Google Lens follow-up field
appears, instead of waiting for the Google tab to finish loading.

## Current Behavior

`background.js` waits for `chrome.tabs.onUpdated` with `status === 'complete'`
before it retrieves the pending follow-up job and injects `content/lens-query.js`.
That script then searches for the follow-up field and observes DOM changes until
the field appears. Waiting for the full page load is unnecessary because the
field can appear while Google is still loading other page content.

## Design

Register `content/lens-query.js` itself in `manifest.json` with
`run_at: "document_start"` and the existing Lens/Google host matches. At that
early point it asks the service worker for a query job for its tab. The worker
returns a job only when the URL is a supported Lens result/search page, applies
the existing verification-page guard, and coordinates job consumption with the
existing `tabs.onUpdated` recovery handler so only one path claims a job.

After receiving a job, the content script begins observing for the follow-up
field and submits immediately when that field becomes available. It must handle
`document.documentElement` not existing yet by deferring observer setup until
the document root is created. Use the existing request ID marker to prevent
duplicate execution for the same navigation. Start the existing field timeout
after the document's `load` event so earlier injection does not shorten the
current fallback window. Retain the localized fallback for pages where no
supported field appears.

Keep the existing `tabs.onUpdated` complete handler as a recovery path for
pages where the early content-script request or injection fails. Both paths
must share a per-tab claim mechanism so they cannot consume or submit the same
query twice. No new extension permissions are needed. Verification and
robot-check pages remain excluded from automatic submission and continue to
show guidance.

## Scope

- Start page-query handling before Google finishes loading.
- Submit on first detection of the existing supported follow-up field.
- Preserve existing query text, page guards, safe submit strategy, fallback,
  request ID handling, and user permissions.
- Add focused coverage for early startup, delayed field creation,
  non-search/verification pages, and duplicate-claim prevention.
- Do not change image upload timing or the search result UI.

## Validation

- Run the page-query end-to-end fixture with the field initially absent, then
  added during page loading; assert it is submitted without waiting for the
  page's `load` event.
- Verify standard submit controls, custom search controls, and Enter handling
  continue to submit at most once.
- Verify verification pages remain untouched and unsupported pages show the
  existing guidance.
- Run the unit suite, syntax checks, and manifest JSON validation.

## Limitations

Google can change its page structure or event handling. Fixture tests verify
the extension's timing and safety logic, but a real Google Lens session is
still needed to confirm the current Google DOM accepts the automatic action.
