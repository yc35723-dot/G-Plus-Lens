(() => {
  function startPageQuery(config) {
    if (!config || typeof config.query !== 'string' || !config.query.trim()) return;

    const root = document.documentElement;
    if (!root) {
      const rootObserver = new MutationObserver(() => {
        if (!document.documentElement) return;
        rootObserver.disconnect();
        startPageQuery(config);
      });
      rootObserver.observe(document, { childList: true });
      return;
    }

    const requestId = String(config.requestId || '');
    if (root.dataset.gplensPageQueryId === requestId) return;
    root.dataset.gplensPageQueryId = requestId;

    let observer = null;
    let timeout = 0;
    let readyTimer = 0;
    let loadListener = null;
    let finished = false;
    let pageReady = document.readyState === 'complete';

    function showFallback(fallbackText = config.fallbackMessage) {
      if (document.querySelector('[data-gplens-fallback]')) return;
      const notice = document.createElement('div');
      notice.dataset.gplensFallback = '';
      notice.setAttribute('role', 'status');
      notice.setAttribute('aria-live', 'polite');
      notice.style.cssText = [
        'position:fixed',
        'right:20px',
        'bottom:20px',
        'z-index:2147483647',
        'display:flex',
        'align-items:center',
        'gap:16px',
        'max-width:min(560px,calc(100vw - 40px))',
        'padding:12px 16px',
        'border:1px solid #dadce0',
        'border-radius:8px',
        'background:#fff',
        'box-shadow:0 4px 16px rgba(0,0,0,.24)',
        'color:#202124',
        'font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif',
      ].join(';');

      const message = document.createElement('span');
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.textContent = config.dismissLabel || 'Dismiss';
      dismiss.setAttribute('aria-label', dismiss.textContent);
      dismiss.style.cssText = [
        'flex:0 0 auto',
        'padding:4px 8px',
        'border:0',
        'border-radius:4px',
        'background:transparent',
        'color:#1a73e8',
        'cursor:pointer',
        'font:inherit',
      ].join(';');
      dismiss.addEventListener('click', () => notice.remove(), { once: true });
      notice.append(message, dismiss);
      (document.body || root).appendChild(notice);
      message.textContent = fallbackText || 'Enter your question in the search field.';
    }

    function isVisible(field) {
      if (!field.isConnected || field.disabled || field.readOnly) return false;
      const style = getComputedStyle(field);
      const box = field.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
    }

    function hasFollowupLabel(field) {
      const labels = [
        field.getAttribute('placeholder'),
        field.getAttribute('aria-label'),
        field.getAttribute('title'),
        field.getAttribute('data-placeholder'),
        field.id
          ? Array.from(document.querySelectorAll('label'))
            .find((label) => label.htmlFor === field.id)?.textContent
          : '',
      ];
      const text = labels.filter(Boolean).join(' ').toLowerCase();
      return /(?:add|include|refine).{0,40}(?:search|query)|(?:search|query).{0,40}(?:add|more)/i.test(text) ||
        /(?:加入|新增|添加).{0,24}(?:搜尋|搜索)|(?:搜尋|搜索).{0,24}(?:加入|新增|添加)/i.test(text);
    }

    function findFollowupField() {
      return Array.from(
        document.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable="true"], [role="textbox"]'),
      ).find((field) => {
        if (!isVisible(field) || !hasFollowupLabel(field)) return false;
        if (field instanceof HTMLInputElement && !['text', 'search'].includes(field.type)) return false;
        return true;
      });
    }

    function setFieldValue(field) {
      field.focus({ preventScroll: true });
      if (field.isContentEditable) {
        field.textContent = config.query;
      } else {
        const prototype = field instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(field, config.query);
        else field.value = config.query;
      }
      field.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertText',
        data: config.query,
      }));
      field.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    }

    function submitOnce(field) {
      const form = field.form || field.closest('form');
      const submitter = form && Array.from(form.elements).find((control) => {
        const isSubmitControl =
          (control instanceof HTMLButtonElement && control.type === 'submit') ||
          (control instanceof HTMLInputElement && ['submit', 'image'].includes(control.type));
        return isSubmitControl && isVisible(control);
      });
      if (submitter) {
        submitter.click();
        return true;
      }
      const scopes = [
        form,
        field.closest('[role="search"]'),
        field.parentElement,
        field.parentElement?.parentElement,
      ].filter((scope, index, list) => scope && list.indexOf(scope) === index);
      for (const scope of scopes) {
        const searchControl = Array.from(
          scope.querySelectorAll('button, [role="button"], input[type="button"], input[type="image"]'),
        ).find((control) => {
          if (!isVisible(control)) return false;
          const labels = [
            control.getAttribute('aria-label'),
            control.getAttribute('title'),
            control.value,
            control.textContent,
          ].filter(Boolean).map((label) => label.trim());
          return labels.some((label) => /^(?:google\s*)?(?:search|搜尋|搜索)$/i.test(label));
        });
        if (searchControl) {
          searchControl.click();
          return true;
        }
      }

      const enter = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      });
      const handled = !field.dispatchEvent(enter);
      field.dispatchEvent(new KeyboardEvent('keyup', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
      }));
      return handled;
    }

    function finish() {
      finished = true;
      clearTimeout(timeout);
      clearTimeout(readyTimer);
      observer?.disconnect();
      if (loadListener) window.removeEventListener('load', loadListener);
    }

    function attempt() {
      if (finished || !pageReady) return;
      const field = findFollowupField();
      if (!field) return;
      finish();
      try {
        setFieldValue(field);
        if (!submitOnce(field)) showFallback(config.submitFallbackMessage);
      } catch (error) {
        console.error('Unable to submit the page query to Google Lens:', error);
        showFallback();
      }
    }

    if (config.allowSearch === false) {
      showFallback();
      return;
    }

    const timeoutMs = Math.min(Math.max(Number(config.timeoutMs) || 12000, 100), 20000);
    const startTimeout = () => {
      loadListener = null;
      if (finished || timeout) return;
      timeout = setTimeout(() => {
        finish();
        showFallback();
      }, timeoutMs);
    };
    const handleLoad = () => {
      loadListener = null;
      pageReady = true;
      startTimeout();
      readyTimer = setTimeout(attempt, 0);
    };

    observer = new MutationObserver(attempt);
    observer.observe(root, { attributes: true, childList: true, subtree: true });
    if (pageReady) {
      startTimeout();
      attempt();
    } else {
      loadListener = handleLoad;
      window.addEventListener('load', handleLoad, { once: true });
    }
  }

  function startAiQuery(config) {
    if (!config || typeof config.query !== 'string' || !config.query.trim()) return;
    const hasScreenshot =
      config.hasScreenshot === true ||
      (typeof config.dataUrl === 'string' && config.dataUrl.length > 0);
    if (hasScreenshot && (typeof config.dataUrl !== 'string' || !config.dataUrl)) return;

    const root = document.documentElement;
    if (!root) {
      const rootObserver = new MutationObserver(() => {
        if (!document.documentElement) return;
        rootObserver.disconnect();
        startAiQuery(config);
      });
      rootObserver.observe(document, { childList: true });
      return;
    }

    const requestId = String(config.requestId || '');
    if (root.dataset.gplensAiQueryId === requestId) return;
    root.dataset.gplensAiQueryId = requestId;

    const clampTimeout = (value, fallback, min, max) => {
      const numeric = Number(value);
      if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
      return Math.min(Math.max(numeric, min), max);
    };
    const composerTimeoutMs = clampTimeout(config.composerTimeoutMs, 20000, 100, 120000);
    const pasteTimeoutMs = clampTimeout(config.pasteTimeoutMs, 5000, 100, 60000);
    const typeSettleMs = clampTimeout(config.typeSettleMs, 300, 0, 10000);
    const submitTimeoutMs = clampTimeout(config.submitTimeoutMs, 30000, 200, 120000);
    const clickGraceMs = Math.min(5000, Math.max(1500, Math.floor(submitTimeoutMs / 8)));
    const sendReadyMs = 6000;
    const fileName =
      typeof config.fileName === 'string' && config.fileName ? config.fileName : 'screenshot.png';
    const query = config.query.trim();

    let finished = false;
    let proceeding = false;
    let claimed = false;
    let observer = null;
    const timers = new Set();

    function later(fn, ms) {
      const id = setTimeout(() => {
        timers.delete(id);
        if (!finished) fn();
      }, ms);
      timers.add(id);
      return id;
    }

    function cleanup() {
      for (const id of timers) clearTimeout(id);
      timers.clear();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
    }

    function report(type, extra) {
      try {
        const pending = chrome.runtime.sendMessage({ type, requestId, ...extra });
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch {
        /* the extension context or tab is gone */
      }
    }

    function succeed() {
      if (finished) return;
      finished = true;
      cleanup();
      report('gplens:ai-done');
    }

    function fallback(reason) {
      if (finished) return;
      finished = true;
      cleanup();
      report('gplens:ai-fallback', { reason });
    }

    function reportSubmitted() {
      return new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'gplens:ai-submitted', requestId }, () => {
            void chrome.runtime.lastError;
            resolve();
          });
        } catch {
          resolve();
        }
      });
    }

    function parseLocation() {
      try {
        return new URL(String(location.href));
      } catch {
        return null;
      }
    }

    function isVerificationPage() {
      const parsed = parseLocation();
      return Boolean(parsed && /^\/(?:sorry|recaptcha)(?:\/|$)/i.test(parsed.pathname));
    }

    function isSearchUrl() {
      const parsed = parseLocation();
      if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== 'www.google.com') return false;
      if (parsed.pathname !== '/search') return false;
      // Google drops "udm=50" on some AI Mode navigations and keeps only atvm/ictx.
      return parsed.searchParams.get('udm') === '50' ||
        parsed.searchParams.has('atvm') ||
        parsed.searchParams.has('ictx');
    }

    // The EMPTY composer page also lives at /search?udm=50&aep=...&sei=..., so a bare /search URL
    // is NOT a result. A query (or a Lens-style vsrid) proves the question was submitted.
    function isResultPage() {
      const parsed = parseLocation();
      if (!parsed || !isSearchUrl()) return false;
      return Boolean((parsed.searchParams.get('q') || '').trim()) || parsed.searchParams.has('vsrid');
    }

    // Real AI Mode answers can land on /search?udm=50 with an EMPTY q (…&ictx=2&zs=1&atvm=2).
    // The URL captured before submitting is the baseline: anything else that is an AI search URL
    // is the submitted state. The old check only accepted q/vsrid, so it never recognised the
    // result, kept clicking send, and every extra click re-sent the screenshot as a new file
    // (Google: "部分檔案無法上傳，因為一次只能上傳 10 個附件").
    function isSubmittedResultPage(baseline) {
      if (!isSearchUrl()) return false;
      return String(location.href) !== baseline;
    }

    function isShown(node) {
      if (!node || !node.isConnected || node.disabled || node.readOnly) return false;
      if (node.getAttribute('aria-hidden') === 'true') return false;
      const style = getComputedStyle(node);
      const box = node.getBoundingClientRect();
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number(style.opacity) !== 0 &&
        box.width > 0 &&
        box.height > 0
      );
    }

    function findComposer() {
      const fields = Array.from(
        document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'),
      );
      return fields.find((field) => {
        if (field.getAttribute('contenteditable') !== 'true' &&
            field.getAttribute('role') !== 'textbox' &&
            field.tagName !== 'TEXTAREA') {
          return false;
        }
        return isShown(field);
      }) || null;
    }

    function countBlobImages() {
      let count = 0;
      for (const image of document.querySelectorAll('img')) {
        if (!String(image.currentSrc || image.src || '').startsWith('blob:')) continue;
        if (isShown(image)) count += 1;
      }
      return count;
    }

    // Google renders attachments as blob: thumbnails, so counting those is precise; a plain
    // whole-page image count matched lazy-loaded result images and accepted the paste too early.
    function containerHasAttachment(composer) {
      let scope = composer;
      for (let depth = 0; depth < 5 && scope; depth += 1) {
        scope = scope.parentElement;
        if (!scope) break;
        if (scope.querySelector('img[src^="blob:"]')) return true;
        const text = scope.innerText || '';
        if (text && text.includes(fileName)) return true;
      }
      return false;
    }

    function pageMentionsFile() {
      const text = document.body?.innerText || '';
      return Boolean(text && text.includes(fileName));
    }

    function screenshotFile(dataUrl) {
      const comma = dataUrl.indexOf(',');
      if (comma < 0) throw new Error('Invalid screenshot data');
      const mime = (dataUrl.slice(5, comma).split(';')[0] || 'image/png').trim();
      const binary = atob(dataUrl.slice(comma + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return new File([bytes], fileName, { type: mime });
    }

    function claimPasteSlot() {
      return new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'gplens:ai-claim', requestId }, (response) => {
            void chrome.runtime.lastError;
            const status = response?.status;
            resolve(status === 'granted' || status === 'already' ? status : 'missing');
          });
        } catch {
          resolve('missing');
        }
      });
    }

    // Wait for the background slot. 'granted' = this document pastes; 'already' = another
    // document of the same request already pasted, so this one only types and submits.
    async function claimPasteSlotWithRetry() {
      for (let i = 0; i < 24; i += 1) {
        if (finished) return 'missing';
        const status = await claimPasteSlot();
        if (status !== 'missing') return status;
        if (finished) return 'missing';
        await new Promise((resolve) => later(resolve, 250));
      }
      return 'missing';
    }

    function releasePasteSlot() {
      try {
        const pending = chrome.runtime.sendMessage({ type: 'gplens:ai-release', requestId });
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch {
        /* the extension context or tab is gone */
      }
    }

    // Returns 'attached' | 'failed'. Only one document per request pastes the screenshot; when
    // another document of this request already pasted, this one skips the paste and still types
    // and submits, reusing the image that is already in the conversation.
    async function attachScreenshot(composer) {
      if (claimed) return 'attached';
      const slot = await claimPasteSlotWithRetry();
      if (finished) return 'failed';
      if (slot === 'already') return 'attached';
      if (slot !== 'granted') return 'failed';
      claimed = true;

      const transfer = new DataTransfer();
      transfer.items.add(screenshotFile(config.dataUrl));
      composer.focus({ preventScroll: true });
      const beforeBlobs = countBlobImages();
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: transfer,
      });
      // Dispatching alone is not proof: wait until the page shows the attachment
      // (blob thumbnail or the file name announced), otherwise fall back to Lens.
      composer.dispatchEvent(event);

      const deadline = Date.now() + pasteTimeoutMs;
      const accepted = await new Promise((resolve) => {
        const check = () => {
          if (finished) return resolve(false);
          if (pageMentionsFile() || containerHasAttachment(composer) || countBlobImages() > beforeBlobs) {
            return resolve(true);
          }
          if (Date.now() >= deadline) return resolve(false);
          later(check, 100);
        };
        later(check, 100);
      });
      if (!accepted) releasePasteSlot();
      return accepted ? 'attached' : 'failed';
    }

    function fillComposer(composer, value) {
      composer.focus({ preventScroll: true });
      if (composer.isContentEditable) {
        composer.textContent = value;
      } else {
        const prototype = composer.tagName === 'TEXTAREA'
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(composer, value);
        else composer.value = value;
      }
      composer.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertText',
        data: value,
      }));
      composer.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      const current = composer.isContentEditable ? composer.textContent : composer.value;
      return String(current || '').trim() === value;
    }

    function pressEnter(composer) {
      const keyboard = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 };
      composer.dispatchEvent(new KeyboardEvent('keydown', {
        ...keyboard, bubbles: true, cancelable: true, composed: true,
      }));
      composer.dispatchEvent(new KeyboardEvent('keypress', {
        ...keyboard, charCode: 13, bubbles: true, cancelable: true, composed: true,
      }));
      composer.dispatchEvent(new KeyboardEvent('keyup', {
        ...keyboard, bubbles: true, cancelable: true, composed: true,
      }));
    }

    function findSendButton(composer) {
      const strict = /^(?:傳送|送出|發送|发送|提交|send|submit)$/i;
      const relaxed = /(?:傳送|送出|發送|发送|提交|send message|send question)/i;
      const labelOf = (control) => [
        control.getAttribute('aria-label'),
        control.getAttribute('data-tooltip'),
        control.getAttribute('title'),
        control.value,
        control.textContent,
      ].filter(Boolean).map((label) => String(label).trim()).filter(Boolean);
      const usable = (control) => {
        if (!isShown(control) || control.disabled) return false;
        if (control.getAttribute('aria-disabled') === 'true') return false;
        return true;
      };
      // Walk outward from the composer so the closest matching control wins.
      const seen = new Set();
      const candidates = [];
      let scope = composer;
      for (let depth = 0; depth < 8 && scope; depth += 1) {
        const controls = scope.querySelectorAll(
          'button, [role="button"], input[type="submit"], input[type="image"], input[type="button"]',
        );
        for (const control of controls) {
          if (seen.has(control)) continue;
          seen.add(control);
          if (!usable(control)) continue;
          const labels = labelOf(control);
          if (!labels.length) continue;
          if (labels.some((label) => strict.test(label))) return control;
          if (labels.some((label) => relaxed.test(label))) candidates.push(control);
        }
        scope = scope.parentElement;
      }
      return candidates[0] || null;
    }

    // While the screenshot is still uploading, AI Mode keeps the send control disabled and drops
    // the synthetic Enter — the reason a user sometimes had to press Enter manually. Wait for the
    // enabled send control (it appears once the composer has text) before pressing Enter.
    function waitForSendReady(composer, timeoutMs) {
      return new Promise((resolve) => {
        const deadline = Date.now() + timeoutMs;
        const check = () => {
          if (finished || deadline <= Date.now()) return resolve(false);
          const button = findSendButton(composer);
          if (button) return resolve(true);
          later(check, 150);
        };
        later(check, 150);
      });
    }

    function stopIndicatorShown() {
      const nodes = document.querySelectorAll('button[aria-label], [role="button"][aria-label]');
      for (const node of nodes) {
        const label = String(node.getAttribute('aria-label') || '').trim();
        if (/^(?:停止|停止生成|停止回答|stop|stop response|stop generating)$/i.test(label) && isShown(node)) {
          return true;
        }
      }
      return false;
    }

    function watchUntilSubmitted(composer, baseline) {
      const deadline = Date.now() + submitTimeoutMs;
      let clicks = 0;
      let lastClickAt = 0;
      let streamingSince = 0;
      const tick = () => {
        if (finished) return;
        if (isVerificationPage()) return void fallback('verification-page');
        if (isResultPage() || isSubmittedResultPage(baseline)) return void succeed();
        if (stopIndicatorShown()) {
          if (!streamingSince) streamingSince = Date.now();
          // The answer is streaming in place without a URL change: that IS the result.
          if (Date.now() - streamingSince >= 3000) return void succeed();
        } else {
          streamingSince = 0;
        }
        if (Date.now() >= deadline) return void fallback('submit-timeout');

        // The composer can be re-rendered after Enter; keep tracking a live one.
        let target = composer;
        if (!target || !target.isConnected || !isShown(target)) {
          const next = findComposer();
          if (next) {
            composer = next;
            target = next;
          }
        }
        // Synthetic Enter is sometimes ignored, so click the enabled send control as fallback.
        // At most two clicks: every extra click re-sends the message and re-uploads the image.
        if (clicks < 2 && Date.now() - lastClickAt >= 1500) {
          const button = target ? findSendButton(target) : null;
          if (button) {
            clicks += 1;
            lastClickAt = Date.now();
            try { button.click(); } catch { /* ignore */ }
          }
        }
        later(tick, 250);
      };
      later(tick, clickGraceMs);
    }

    function proceed(composer) {
      if (finished || proceeding) return;
      if (isVerificationPage()) return void fallback('verification-page');
      if (isResultPage()) return void succeed();
      proceeding = true;
      const baseline = String(location.href);
      // Without a screenshot there is nothing to paste: skip the paste claim, the
      // ClipboardEvent and the attachment wait entirely and go straight to typing.
      Promise.resolve()
        .then(() => (hasScreenshot ? attachScreenshot(composer) : 'attached'))
        .catch((error) => {
          console.error('Unable to paste the screenshot into Google AI Mode:', error);
          return 'failed';
        })
        .then((state) => {
          if (finished) return;
          if (state !== 'attached') return void fallback('paste-failed');
          if (!composer.isConnected || !isShown(composer)) return void fallback('composer-lost');
          if (!fillComposer(composer, query)) return void fallback('type-failed');
          return waitForSendReady(composer, sendReadyMs).then(() => {
            if (finished) return;
            later(async () => {
              if (finished) return;
              if (isVerificationPage()) return void fallback('verification-page');
              if (isSubmittedResultPage(baseline)) return void succeed();
              if (!composer.isConnected) return void fallback('composer-lost');
              // Record the send BEFORE pressing Enter: AI Mode navigates to a fresh document
              // for the answer, and that document must see submitted:true and stay read-only.
              await reportSubmitted();
              if (finished) return;
              pressEnter(composer);
              watchUntilSubmitted(composer, baseline);
            }, typeSettleMs);
          });
        })
        .catch((error) => {
          console.error('Unable to submit the query in Google AI Mode:', error);
          fallback('script-error');
        });
    }

    try {
      if (isVerificationPage()) return void fallback('verification-page');
      // A previous document of this request already submitted; this page is where it landed.
      // Never paste or type again — that only produced duplicate attachments.
      if (config.submitted) return void succeed();
      if (isResultPage()) return void succeed();

      let composer = findComposer();
      if (composer) return void proceed(composer);

      let deadline = document.readyState === 'complete' ? Date.now() + composerTimeoutMs : 0;
      if (!deadline) {
        deadline = Date.now() + composerTimeoutMs;
        let loadTimer = later(() => {
          loadTimer = null;
          deadline = Date.now() + composerTimeoutMs;
        }, 15000);
        const armAfterLoad = () => {
          if (finished || loadTimer == null) return;
          clearTimeout(loadTimer);
          timers.delete(loadTimer);
          loadTimer = null;
          deadline = Date.now() + composerTimeoutMs;
        };
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('load', armAfterLoad, { once: true });
        }
      }
      const waitForComposer = () => {
        if (finished || proceeding) return;
        if (isVerificationPage()) return void fallback('verification-page');
        if (isResultPage()) return void succeed();
        composer = findComposer();
        if (composer) {
          if (observer) {
            observer.disconnect();
            observer = null;
          }
          return void proceed(composer);
        }
        if (deadline && Date.now() >= deadline) return void fallback('composer-timeout');
        later(waitForComposer, 150);
      };
      observer = new MutationObserver(waitForComposer);
      observer.observe(root, { attributes: true, childList: true, subtree: true });
      later(waitForComposer, 150);
    } catch (error) {
      console.error('Unable to start the Google AI Mode page query:', error);
      fallback('script-error');
    }
  }

  function runPageQuery(config) {
    if (config?.mode === 'ai') startAiQuery(config);
    else startPageQuery(config);
  }

  const config = globalThis.__GPLENS_PAGE_QUERY__;
  if (config) {
    delete globalThis.__GPLENS_PAGE_QUERY__;
    runPageQuery(config);
    return;
  }
  if (globalThis.__GPLENS_PAGE_QUERY_BOOTSTRAP__) return;
  globalThis.__GPLENS_PAGE_QUERY_BOOTSTRAP__ = true;
  chrome.runtime.sendMessage({ type: 'gplens:followup-ready' }).then((response) => {
    if (response?.error) {
      console.error(response.error);
      return;
    }
    if (response?.config) runPageQuery(response.config);
  }).catch((error) => {
    console.error('Unable to request the early Google Lens page query:', error);
  });
})();
