(async () => {
  const INIT = globalThis.__GPLENS_INIT__;
  delete globalThis.__GPLENS_INIT__;
  const HOST_ID = 'gplens-overlay-host';
  if (!INIT || document.getElementById(HOST_ID)) return;

  const MIN_SIZE = 12;
  const RESIZE_DELAY = 300;
  const rootEl = document.documentElement;
  const allowScroll = Boolean(INIT.scrollDuringSelection);
  const enablePdfScrollMode = allowScroll && Boolean(INIT.enablePdfScrollMode);
  const previouslyFocusedElement = document.activeElement;

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = `
    .root {
      position: absolute; left: 0; top: 0; overflow: hidden; cursor: crosshair;
      font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
      -webkit-user-select: none; user-select: none; touch-action: none;
      -webkit-tap-highlight-color: transparent;
    }
    .shot { position: absolute; left: 0; top: 0; pointer-events: none; }
    .shot img { display: block; pointer-events: none; }
    .shade { position: absolute; background: rgba(0, 0, 0, .4); pointer-events: none; }
    .box {
      position: absolute; box-sizing: border-box; display: none;
      border: 2px solid #fff; border-radius: 6px;
      box-shadow: 0 0 0 1px rgba(0, 0, 0, .25);
      pointer-events: none;
    }
    .corner {
      position: absolute; width: 18px; height: 18px; box-sizing: border-box;
      border: 0 solid #fff;
    }
    .corner.tl { left: -2px; top: -2px; border-left-width: 3px; border-top-width: 3px; border-top-left-radius: 6px; }
    .corner.tr { right: -2px; top: -2px; border-right-width: 3px; border-top-width: 3px; border-top-right-radius: 6px; }
    .corner.bl { left: -2px; bottom: -2px; border-left-width: 3px; border-bottom-width: 3px; border-bottom-left-radius: 6px; }
    .corner.br { right: -2px; bottom: -2px; border-right-width: 3px; border-bottom-width: 3px; border-bottom-right-radius: 6px; }
    .handle { position: absolute; pointer-events: auto; }
    .handle[data-d="n"], .handle[data-d="s"] { left: 12px; right: 12px; height: 10px; cursor: ns-resize; }
    .handle[data-d="n"] { top: -5px; }
    .handle[data-d="s"] { bottom: -5px; }
    .handle[data-d="w"], .handle[data-d="e"] { top: 12px; bottom: 12px; width: 10px; cursor: ew-resize; }
    .handle[data-d="w"] { left: -5px; }
    .handle[data-d="e"] { right: -5px; }
    .handle[data-d="nw"], .handle[data-d="ne"], .handle[data-d="sw"], .handle[data-d="se"] { width: 18px; height: 18px; }
    .handle[data-d="nw"] { left: -6px; top: -6px; cursor: nwse-resize; }
    .handle[data-d="ne"] { right: -6px; top: -6px; cursor: nesw-resize; }
    .handle[data-d="sw"] { left: -6px; bottom: -6px; cursor: nesw-resize; }
    .handle[data-d="se"] { right: -6px; bottom: -6px; cursor: nwse-resize; }
    .close {
      width: 32px; height: 32px;
      padding: 0; margin: 0; border: 0; border-radius: 50%;
      background: rgba(32, 33, 36, .62); color: #fff; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      pointer-events: auto;
    }
    .close:hover { background: rgba(32, 33, 36, .82); }
    .close svg { display: block; width: 14px; height: 14px; }
    .toolbar {
      position: absolute; top: 12px; right: 12px; display: flex;
      align-items: center; gap: 8px; z-index: 1;
    }
    .page-query {
      box-sizing: border-box; display: flex; align-items: center;
      width: min(320px, calc(100vw - 64px)); height: 36px;
      padding: 0 12px; border: 1px solid rgba(60, 64, 67, .22);
      border-radius: 20px; background: #fff; color: #202124;
      box-shadow: 0 2px 6px rgba(0, 0, 0, .24);
      pointer-events: auto;
    }
    .page-query.is-hidden { display: none; }
    .page-query svg { flex: 0 0 auto; width: 18px; height: 18px; color: #5f6368; }
    .page-query input {
      box-sizing: border-box; width: 100%; min-width: 0; height: 100%;
      padding: 0 8px; border: 0; outline: 0; background: transparent;
      color: inherit; font: inherit; user-select: text;
    }
    .page-query:focus-within { border-color: #1a73e8; }
    .page-query:focus-within input:focus-visible { outline: none; }
    .page-query:focus-within:has(input:focus-visible) {
      outline: 2px solid #1a73e8; outline-offset: 2px;
    }
    .pdf-scroll-toggle {
      position: absolute; left: 12px; top: 12px; display: inline-flex;
      align-items: center; justify-content: center; box-sizing: border-box;
      min-height: 32px; padding: 6px 12px; border: 0; border-radius: 18px;
      background: rgba(32, 33, 36, .82); color: #fff; cursor: pointer;
      font: inherit; pointer-events: auto;
    }
    .pdf-scroll-toggle:hover { background: rgba(32, 33, 36, .96); }
    .close:focus-visible, .pdf-scroll-toggle:focus-visible {
      outline: 2px solid #fff; outline-offset: 2px;
    }
    :host([data-pdf-scroll-mode]) * { pointer-events: none !important; }
    :host([data-pdf-scroll-mode]) .close,
    :host([data-pdf-scroll-mode]) .pdf-scroll-toggle {
      pointer-events: auto !important;
    }
    .status {
      position: absolute; top: 12px; left: 50%; transform: translateX(-50%);
      display: none; max-width: min(80vw, 480px); padding: 8px 12px;
      border-radius: 6px; background: rgba(32, 33, 36, .9); color: #fff;
      text-align: center; pointer-events: none;
    }
  `;

  const root = document.createElement('div');
  root.className = 'root';
  root.tabIndex = -1;

  const shot = document.createElement('div');
  shot.className = 'shot';
  let img = null;
  if (INIT.shot) {
    img = document.createElement('img');
    img.src = INIT.shot;
    img.draggable = false;
    img.alt = '';
    shot.appendChild(img);
  }

  const shades = [];
  for (let i = 0; i < 4; i += 1) {
    const node = document.createElement('div');
    node.className = 'shade';
    root.appendChild(node);
    shades.push(node);
  }

  const box = document.createElement('div');
  box.className = 'box';
  for (const name of ['tl', 'tr', 'bl', 'br']) {
    const corner = document.createElement('div');
    corner.className = `corner ${name}`;
    box.appendChild(corner);
  }
  for (const dir of ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se']) {
    const handle = document.createElement('div');
    handle.className = 'handle';
    handle.dataset.d = dir;
    box.appendChild(handle);
  }
  root.appendChild(box);

  const pdfScrollBtn = enablePdfScrollMode ? document.createElement('button') : null;
  if (pdfScrollBtn) {
    pdfScrollBtn.className = 'pdf-scroll-toggle';
    pdfScrollBtn.type = 'button';
    pdfScrollBtn.textContent = INIT.messages?.pdfScroll || 'Scroll PDF';
    pdfScrollBtn.title = pdfScrollBtn.textContent;
    root.appendChild(pdfScrollBtn);
  }

  const closeBtn = document.createElement('button');
  closeBtn.className = 'close';
  closeBtn.type = 'button';
  closeBtn.title = INIT.messages?.close || 'Close';
  closeBtn.setAttribute('aria-label', INIT.messages?.close || 'Close');
  closeBtn.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z"/></svg>';

  const toolbar = document.createElement('div');
  toolbar.className = 'toolbar';
  const queryForm = document.createElement('form');
  queryForm.className = 'page-query';
  queryForm.setAttribute('role', 'search');
  const queryIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  queryIcon.setAttribute('viewBox', '0 0 24 24');
  queryIcon.setAttribute('aria-hidden', 'true');
  queryIcon.innerHTML =
    '<circle cx="10.8" cy="10.8" r="6.8" fill="none" stroke="currentColor" stroke-width="2"/><path d="m16 16 5 5" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2"/>';
  const queryInput = document.createElement('input');
  queryInput.type = 'search';
  queryInput.name = 'page-question';
  queryInput.autocomplete = 'off';
  queryInput.placeholder = INIT.messages?.askPage || 'Ask about this page';
  queryInput.setAttribute('aria-label', queryInput.placeholder);
  queryForm.append(queryIcon, queryInput);
  toolbar.append(queryForm, closeBtn);
  root.appendChild(toolbar);

  const status = document.createElement('div');
  status.className = 'status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  root.appendChild(status);

  shadow.append(style);
  if (img) shadow.appendChild(shot);
  shadow.appendChild(root);
  rootEl.appendChild(host);
  root.style.touchAction = allowScroll ? 'pan-x pan-y' : 'none';

  let canvasSize = { w: 1, h: 1 };
  let clip = { w: 1, h: 1 };
  let rect = null;
  let drag = null;
  let resizeTimer = 0;
  let closed = false;
  let pdfScrollMode = false;
  let captureVisibility = null;

  function layout() {
    canvasSize = {
      w: Math.max(1, window.innerWidth),
      h: Math.max(1, window.innerHeight),
    };
    clip = {
      w: Math.max(1, rootEl.clientWidth || canvasSize.w),
      h: Math.max(1, rootEl.clientHeight || canvasSize.h),
    };
    root.style.width = `${clip.w}px`;
    root.style.height = `${clip.h}px`;
    if (img) {
      img.style.width = `${canvasSize.w}px`;
      img.style.height = `${canvasSize.h}px`;
      shot.style.width = `${canvasSize.w}px`;
      shot.style.height = `${canvasSize.h}px`;
    }
    if (rect) {
      rect.x = Math.min(rect.x, clip.w);
      rect.y = Math.min(rect.y, clip.h);
      rect.w = Math.max(MIN_SIZE, Math.min(rect.w, clip.w - rect.x));
      rect.h = Math.max(MIN_SIZE, Math.min(rect.h, clip.h - rect.y));
    }
    render();
  }

  function render() {
    const w = clip.w;
    const h = clip.h;
    queryForm.classList.toggle('is-hidden', Boolean(drag));
    if (!rect) {
      box.style.display = 'none';
      shades[0].style.cssText = `left:0;top:0;width:${w}px;height:${h}px;`;
      for (let i = 1; i < 4; i += 1) shades[i].style.cssText = 'left:0;top:0;width:0;height:0;';
      return;
    }
    const x = Math.round(rect.x);
    const y = Math.round(rect.y);
    const rw = Math.round(rect.w);
    const rh = Math.round(rect.h);

    shades[0].style.cssText = `left:0;top:0;width:${w}px;height:${Math.max(0, y)}px;`;
    shades[1].style.cssText = `left:0;top:${y + rh}px;width:${w}px;height:${Math.max(0, h - y - rh)}px;`;
    shades[2].style.cssText = `left:0;top:${y}px;width:${Math.max(0, x)}px;height:${rh}px;`;
    shades[3].style.cssText = `left:${x + rw}px;top:${y}px;width:${Math.max(0, w - x - rw)}px;height:${rh}px;`;

    box.style.cssText = `display:block;left:${x}px;top:${y}px;width:${rw}px;height:${rh}px;`;

  }

  function clampPoint(x, y) {
    return {
      x: Math.min(Math.max(0, x), clip.w),
      y: Math.min(Math.max(0, y), clip.h),
    };
  }

  function inside(point) {
    return (
      rect &&
      point.x >= rect.x &&
      point.x <= rect.x + rect.w &&
      point.y >= rect.y &&
      point.y <= rect.y + rect.h
    );
  }

  function onPointerDown(ev) {
    if (ev.button !== 0 || closed) return;
    if (
      ev.composedPath().includes(closeBtn) ||
      ev.composedPath().includes(queryForm) ||
      (pdfScrollBtn && ev.composedPath().includes(pdfScrollBtn))
    ) return;
    ev.preventDefault();
    ev.stopPropagation();

    const point = clampPoint(ev.clientX, ev.clientY);
    const dir = ev.target?.dataset?.d || '';

    if (dir && rect) {
      drag = { mode: 'resize', dir, startRect: { ...rect } };
    } else if (rect && inside(point)) {
      drag = { mode: 'inside' };
    } else if (rect && rect.w >= MIN_SIZE && rect.h >= MIN_SIZE) {
      finish(true);
      return;
    } else {
      drag = { mode: 'new', x0: point.x, y0: point.y };
      rect = { x: point.x, y: point.y, w: 0, h: 0 };
    }

    try {
      root.setPointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
    render();
  }

  function onPointerMove(ev) {
    if (!drag || closed || drag.mode === 'inside') return;
    ev.preventDefault();
    const point = clampPoint(ev.clientX, ev.clientY);

    if (drag.mode === 'resize') {
      const { startRect, dir } = drag;
      let left = startRect.x;
      let top = startRect.y;
      let right = startRect.x + startRect.w;
      let bottom = startRect.y + startRect.h;

      if (dir.includes('w')) left = Math.min(point.x, right - MIN_SIZE);
      if (dir.includes('e')) right = Math.max(point.x, left + MIN_SIZE);
      if (dir.includes('n')) top = Math.min(point.y, bottom - MIN_SIZE);
      if (dir.includes('s')) bottom = Math.max(point.y, top + MIN_SIZE);

      left = Math.max(0, left);
      top = Math.max(0, top);
      right = Math.min(clip.w, right);
      bottom = Math.min(clip.h, bottom);

      rect = {
        x: left,
        y: top,
        w: Math.max(MIN_SIZE, right - left),
        h: Math.max(MIN_SIZE, bottom - top),
      };
    } else {
      rect = {
        x: Math.min(drag.x0, point.x),
        y: Math.min(drag.y0, point.y),
        w: Math.abs(point.x - drag.x0),
        h: Math.abs(point.y - drag.y0),
      };
    }
    render();
  }

  function onPointerUp(ev) {
    if (!drag || closed) return;
    ev.preventDefault();
    const mode = drag.mode;
    drag = null;
    render();

    try {
      root.releasePointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }

    if (mode === 'inside') return;

    if (!rect || rect.w < MIN_SIZE || rect.h < MIN_SIZE) {
      rect = null;
      render();
      return;
    }

    if (mode === 'new') {
      search();
      return;
    }

    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => search(), RESIZE_DELAY);
  }

  function onPointerCancel() {
    if (!drag) return;
    drag = null;
    rect = null;
    render();
  }

  function search() {
    if (closed || !rect) return;
    const payload = {
      type: 'gplens:selection',
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        w: Math.round(rect.w),
        h: Math.round(rect.h),
      },
      basis: { w: canvasSize.w, h: canvasSize.h },
      scrollDuringSelection: allowScroll,
    };
    chrome.runtime.sendMessage(payload, (response) => {
      const error = chrome.runtime.lastError;
      if (error || !response?.ok) {
        status.textContent =
          response?.error || INIT.messages?.captureError || 'Unable to capture this area.';
        status.style.display = 'block';
      }
    });
  }

  function onPageQuerySubmit(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const query = queryInput.value.trim();
    if (closed || !query) return;

    chrome.runtime.sendMessage({ type: 'gplens:page-query', query }, (response) => {
      const error = chrome.runtime.lastError;
      if (error || !response?.ok) {
        status.textContent =
          response?.error || INIT.messages?.queryError || 'Unable to start this page search.';
        status.style.display = 'block';
      }
    });
  }

  function finish(notify) {
    if (closed) return;
    closed = true;
    clearTimeout(resizeTimer);
    removeListeners();
    chrome.runtime.onMessage.removeListener(onHostMessage);
    host.remove();
    if (
      previouslyFocusedElement?.isConnected &&
      typeof previouslyFocusedElement.focus === 'function'
    ) {
      previouslyFocusedElement.focus({ preventScroll: true });
    }
    if (notify) {
      chrome.runtime.sendMessage({ type: 'gplens:cancel' }, () => {
        void chrome.runtime.lastError;
      });
    }
  }

  function onHostMessage(msg, _sender, respond) {
    if (!msg) return false;
    if (msg.type === 'gplens:capture-hide') {
      if (!host.isConnected || closed) {
        respond?.({ ok: false });
        return false;
      }
      captureVisibility = host.style.visibility;
      host.style.visibility = 'hidden';
      requestAnimationFrame(() => requestAnimationFrame(() => respond?.({ ok: true })));
      return true;
    }
    if (msg.type === 'gplens:capture-show') {
      host.style.visibility = captureVisibility ?? '';
      captureVisibility = null;
      respond?.({ ok: true });
      return false;
    }
    if (msg.type !== 'gplens:close') return false;
    finish(false);
    if (respond) respond({ ok: true });
    return false;
  }

  function onKeyDown(ev) {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      finish(true);
      return;
    }
    if (queryInput.matches(':focus')) return;
    if (scrollKeys.has(ev.key) && !allowScroll) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }

  function onWheel(ev) {
    if (!allowScroll) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }

    clearSelectionForScroll();
  }

  function onTouchMove(ev) {
    if (allowScroll) {
      clearSelectionForScroll();
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
  }

  function onPageScroll() {
    if (allowScroll) clearSelectionForScroll();
  }

  function clearSelectionForScroll() {
    clearTimeout(resizeTimer);
    drag = null;
    if (!rect) return;
    rect = null;
    render();
  }

  function onPdfScrollClick(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (!pdfScrollBtn || closed) return;

    pdfScrollMode = !pdfScrollMode;
    if (pdfScrollMode) {
      clearSelectionForScroll();
      host.setAttribute('data-pdf-scroll-mode', '');
      host.style.pointerEvents = 'none';
      pdfScrollBtn.textContent = INIT.messages?.resumeSelection || 'Resume selection';
      pdfScrollBtn.title = pdfScrollBtn.textContent;
      pdfScrollBtn.focus({ preventScroll: true });
      return;
    }

    host.removeAttribute('data-pdf-scroll-mode');
    host.style.removeProperty('pointer-events');
    pdfScrollBtn.textContent = INIT.messages?.pdfScroll || 'Scroll PDF';
    pdfScrollBtn.title = pdfScrollBtn.textContent;
    root.focus({ preventScroll: true });
  }

  function onCloseClick(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    finish(true);
  }

  function onResize() {
    layout();
  }

  const scrollKeys = new Set([
    ' ', 'PageDown', 'PageUp', 'Home', 'End',
    'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
  ]);

  const listeners = [
    [root, 'pointerdown', onPointerDown, true],
    [root, 'pointermove', onPointerMove, true],
    [root, 'pointerup', onPointerUp, true],
    [root, 'pointercancel', onPointerCancel, true],
    [host, 'wheel', onWheel, { capture: true, passive: false }],
    [root, 'touchmove', onTouchMove, { capture: true, passive: false }],
    [root, 'contextmenu', (ev) => { ev.preventDefault(); ev.stopPropagation(); }, true],
    [root, 'dragstart', (ev) => ev.preventDefault(), true],
    [queryForm, 'pointerdown', (ev) => ev.stopPropagation(), true],
    [queryForm, 'click', (ev) => ev.stopPropagation(), true],
    [queryForm, 'submit', onPageQuerySubmit, true],
    [closeBtn, 'pointerdown', (ev) => ev.stopPropagation(), true],
    [closeBtn, 'click', onCloseClick, true],
    [window, 'keydown', onKeyDown, true],
    [window, 'resize', onResize, true],
    [window, 'scroll', onPageScroll, true],
  ];
  if (pdfScrollBtn) {
    listeners.push(
      [pdfScrollBtn, 'pointerdown', (ev) => ev.stopPropagation(), true],
      [pdfScrollBtn, 'click', onPdfScrollClick, true],
    );
  }

  function removeListeners() {
    for (const [target, type, fn, opt] of listeners) target.removeEventListener(type, fn, opt);
  }

  for (const [target, type, fn, opt] of listeners) target.addEventListener(type, fn, opt);
  chrome.runtime.onMessage.addListener(onHostMessage);
  if (img) img.addEventListener('load', layout, { once: true });
  layout();
  if (img?.complete) layout();
  root.focus({ preventScroll: true });
})();
