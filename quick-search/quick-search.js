import {
  QUICK_SEARCH_KEY,
  QUICK_SEARCH_NAME_MAX,
  QUICK_SEARCH_PROMPT_MAX,
  getDefaultQuickSearches,
  newQuickSearchId,
  normalizeQuickSearches,
  readQuickSearches,
  writeQuickSearches,
} from '../shared/quick-search.js';

const text = (key, fallback) => chrome.i18n.getMessage(key) || fallback;

const $ = (id) => document.getElementById(id);
const pageTitle = $('page-title');
const pageStatus = $('page-status');
const colName = $('col-name');
const colPrompt = $('col-prompt');
const restoreDefaults = $('restore-defaults');
const restoreLabel = $('restore-label');
const list = $('list');
const empty = $('empty');
const addItem = $('add-item');
const addLabel = $('add-label');
const scrim = $('scrim');
const dialog = $('dialog');
const dialogTitle = $('dialog-title');
const dialogCancel = $('dialog-cancel');
const dialogDone = $('dialog-done');
const dialogForm = $('dialog-form');
const nameLabel = $('name-label');
const promptLabel = $('prompt-label');
const nameInput = $('qs-name');
const promptInput = $('qs-prompt');
const nameError = $('name-error');
const promptError = $('prompt-error');
const dialogError = $('dialog-error');
const linkInput = $('qs-link');
const noShotInput = $('qs-no-shot');
const linkLabel = $('link-label');
const noShotLabel = $('noscreenshot-label');

const PROMPT_MAX_HEIGHT = 340;
const DRAG_THRESHOLD = 4;
const AUTO_SCROLL_EDGE = 56;
const SVG_NS = 'http://www.w3.org/2000/svg';
const uiLang = () => chrome.i18n.getUILanguage();

let items = [];
let loaded = false;
let modal = null; // { mode: 'add' | 'edit', id?: string, trigger: { id?: string } | null }
let queue = Promise.resolve();
let statusTimer = 0;
let drag = null;

applyStaticText();
init().catch((error) => {
  console.error('Unable to load quick searches:', error);
  showStatus(text('quickSearchLoadError', 'Could not load quick search settings.'), true);
});

function applyStaticText() {
  document.title = text('quickSearchDocumentTitle', 'Quick search settings');
  document.documentElement.lang = chrome.i18n.getUILanguage?.() || 'zh-TW';
  pageTitle.textContent = text('quickSearchTitle', '快捷搜尋設定（上到下對應左至右）');
  colName.textContent = text('quickSearchColumnName', '名稱');
  colPrompt.textContent = text('quickSearchColumnPrompt', '提示詞');
  restoreLabel.textContent = text('quickSearchRestoreDefaults', '還原預設');
  restoreDefaults.setAttribute(
    'aria-label',
    text('quickSearchRestoreDefaultsAria', '還原預設快捷搜尋'),
  );
  addLabel.textContent = text('quickSearchAdd', '+ 新增');
  addItem.setAttribute('aria-label', text('quickSearchAdd', '+ 新增'));
  empty.textContent = text(
    'quickSearchEmpty',
    '目前沒有快捷搜尋。按「新增」建立項目，或按「還原預設」恢復預設按鈕。',
  );
  dialogCancel.textContent = text('quickSearchCancel', '取消');
  dialogDone.textContent = text('quickSearchDone', '完成');
  nameLabel.textContent = text('quickSearchName', '名稱');
  promptLabel.textContent = text('quickSearchPrompt', '提示詞');
  linkLabel.textContent = text('quickSearchAttachLink', '附上當前頁面連結');
  noShotLabel.textContent = text('quickSearchNoScreenshot', '不附上截圖');
}

async function init() {
  items = await readQuickSearches(uiLang());
  loaded = true;
  render();

  restoreDefaults.addEventListener('click', onRestoreDefaults);
  addItem.addEventListener('click', () => openDialog('add', null, addItem));
  dialogCancel.addEventListener('click', () => closeDialog());
  dialogForm.addEventListener('submit', (event) => {
    event.preventDefault();
    saveDialog();
  });
  dialogDone.addEventListener('click', saveDialog);
  scrim.addEventListener('pointerdown', (event) => {
    if (event.target === scrim) closeDialog();
  });
  nameInput.addEventListener('input', () => clearFieldError(nameInput, nameError));
  promptInput.addEventListener('input', () => {
    clearFieldError(promptInput, promptError);
    autoGrowPrompt();
  });
  document.addEventListener('keydown', onDocumentKeyDown);

  chrome.storage.onChanged.addListener(onStorageChanged);
}

function onStorageChanged(changes, area) {
  if (area !== 'local' || !changes[QUICK_SEARCH_KEY] || !loaded) return;
  items = normalizeQuickSearches(changes[QUICK_SEARCH_KEY].newValue, uiLang());
  render();
}

function render() {
  // A storage refresh replaces every row, so an in-flight gesture must let go
  // of the old DOM nodes instead of committing them against the new list.
  stopDrag();
  const rows = items.map((item, index) => createRow(item, index));
  list.replaceChildren(...rows);
  list.setAttribute('role', 'list');
  empty.hidden = items.length > 0;
  restoreDefaults.disabled = !loaded;
  addItem.disabled = !loaded;
}

function createRow(item, index) {
  const row = document.createElement('div');
  row.className = 'item-row';
  row.setAttribute('role', 'listitem');
  row.dataset.id = item.id;

  const nameCell = document.createElement('div');
  nameCell.className = 'name-cell';
  const name = document.createElement('span');
  name.className = 'item-name';
  name.textContent = item.name;
  name.title = item.name;
  nameCell.appendChild(name);
  if (item.builtIn) {
    const tag = document.createElement('span');
    tag.className = 'default-tag';
    tag.textContent = text('quickSearchDefaultTag', '（預設）');
    nameCell.appendChild(tag);
  }

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'link-btn edit-link';
  edit.dataset.action = 'edit';
  edit.textContent = text('quickSearchEdit', '編輯');
  edit.setAttribute(
    'aria-label',
    `${text('quickSearchEditAria', '編輯快捷搜尋')}：${item.name}`,
  );
  edit.addEventListener('click', () => openDialog('edit', item.id, edit));

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'link-btn remove-btn';
  remove.dataset.action = 'remove';
  remove.textContent = text('quickSearchRemove', '移除');
  remove.setAttribute(
    'aria-label',
    `${text('quickSearchRemoveAria', '移除快捷搜尋')}：${item.name}`,
  );
  remove.addEventListener('click', () => onRemove(item.id));

  const handle = createDragHandle(item, index);

  row.append(nameCell, edit, remove, handle);
  return row;
}

function createDragHandle(item, index) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'drag-handle';
  button.dataset.action = 'drag';
  button.dataset.id = item.id;
  button.setAttribute(
    'aria-label',
    `${text('quickSearchDragAria', '拖曳排序快捷搜尋')}：${item.name}`,
  );
  button.draggable = false;
  if (items.length < 2) button.setAttribute('aria-disabled', 'true');

  // Lucide "chevrons-up-down": two independent chevrons pointing up and down.
  const icon = document.createElementNS(SVG_NS, 'svg');
  icon.setAttribute('class', 'handle-icon');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '2');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  for (const d of ['m7 15 5 5 5-5', 'm7 9 5-5 5 5']) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    icon.appendChild(path);
  }
  button.appendChild(icon);

  button.addEventListener('pointerdown', (event) => onHandlePointerDown(event, item.id));
  button.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    if (drag) return;
    const from = items.findIndex((entry) => entry.id === item.id);
    const to = from + (event.key === 'ArrowUp' ? -1 : 1);
    if (from < 0 || to < 0 || to >= items.length) return;
    const next = items.slice();
    [next[from], next[to]] = [next[to], next[from]];
    onReorder(next, item.id, { reveal: true });
  });
  return button;
}

function findDragHandle(id) {
  return Array.from(list.querySelectorAll('.drag-handle')).find(
    (node) => node.closest('.item-row')?.dataset.id === id,
  ) || null;
}

function clearTextSelection() {
  const selection = window.getSelection?.();
  if (selection && selection.rangeCount > 0) selection.removeAllRanges();
}

function onHandlePointerDown(event, id) {
  if (drag || !event.isPrimary || event.button !== 0) return;
  const handle = event.currentTarget;
  const row = handle.closest('.item-row');
  if (!row || items.length < 2) return;
  const rowRect = row.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();
  // Stop the browser before it can start a text selection or a native drag.
  event.preventDefault();
  clearTextSelection();
  handle.focus({ preventScroll: true });

  const state = {
    row,
    handle,
    id,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    lastClientY: event.clientY,
    offsetY: event.clientY - rowRect.top,
    height: rowRect.height,
    width: rowRect.width,
    x: rowRect.left - listRect.left - list.clientLeft,
    active: false,
    placeholder: null,
    autoFrame: 0,
  };
  state.onMove = (move) => onHandlePointerMove(state, move);
  state.onUp = (up) => onHandlePointerUp(state, up);
  state.onCancel = (cancel) => {
    if (cancel.pointerId === state.pointerId) stopDrag({ restoreFocus: true });
  };
  state.onLost = (lost) => {
    if (lost.pointerId === state.pointerId) stopDrag({ restoreFocus: true });
  };
  state.onBlur = () => stopDrag();
  state.onScroll = () => {
    if (state.active) positionDraggingRow(state, state.lastClientY);
  };
  state.onSelectStart = (select) => {
    if (select.target !== nameInput && select.target !== promptInput) select.preventDefault();
  };

  drag = state;
  window.addEventListener('pointermove', state.onMove);
  window.addEventListener('pointerup', state.onUp);
  window.addEventListener('pointercancel', state.onCancel);
  window.addEventListener('blur', state.onBlur);
  window.addEventListener('scroll', state.onScroll, { passive: true });
  handle.addEventListener('lostpointercapture', state.onLost);
  try {
    handle.setPointerCapture(event.pointerId);
  } catch {
    /* Without capture the document-level listeners still finish or cancel cleanly. */
  }
}

function onHandlePointerMove(state, event) {
  if (drag !== state || event.pointerId !== state.pointerId) return;
  if (!state.active) {
    if (Math.hypot(event.clientX - state.startX, event.clientY - state.startY) < DRAG_THRESHOLD) {
      return;
    }
    activateDrag(state);
  }
  if (event.cancelable) event.preventDefault();
  state.lastClientY = event.clientY;
  positionDraggingRow(state, event.clientY);
  scheduleAutoScroll(state);
}

function activateDrag(state) {
  const { row } = state;
  const placeholder = document.createElement('div');
  placeholder.className = 'drag-placeholder';
  placeholder.setAttribute('aria-hidden', 'true');
  placeholder.style.height = `${state.height}px`;
  list.insertBefore(placeholder, row);
  state.placeholder = placeholder;
  state.active = true;
  row.style.width = `${state.width}px`;
  row.style.height = `${state.height}px`;
  row.classList.add('is-dragging');
  list.classList.add('is-sorting');
  document.addEventListener('selectstart', state.onSelectStart);
  clearTextSelection();
  positionDraggingRow(state, state.lastClientY);
}

function positionDraggingRow(state, clientY) {
  if (drag !== state || !state.active) return;
  state.lastClientY = clientY;
  const listRect = list.getBoundingClientRect();
  const top = clientY - state.offsetY - listRect.top - list.clientTop;
  // The row stays under the pointer until it reaches the edge of its group,
  // then waits there while the pointer keeps moving to reorder the last slots.
  const maxTop = Math.max(0, list.clientHeight - state.height);
  const y = Math.min(Math.max(top, 0), maxTop);
  state.row.style.transform = `translate3d(${state.x}px, ${y}px, 0)`;

  const center = clientY - state.offsetY + state.height / 2;
  const others = Array.from(list.children).filter(
    (child) => child.classList.contains('item-row') && child !== state.row,
  );
  let target = 0;
  for (const other of others) {
    const rect = other.getBoundingClientRect();
    if (center <= rect.top + rect.height / 2) break;
    target += 1;
  }
  const reference = others[target] || null;
  if (state.placeholder.nextSibling !== reference) {
    list.insertBefore(state.placeholder, reference);
  }
}

function scheduleAutoScroll(state) {
  if (state.autoFrame) return;
  if (state.lastClientY >= AUTO_SCROLL_EDGE && state.lastClientY <= window.innerHeight - AUTO_SCROLL_EDGE) {
    return;
  }
  state.autoFrame = requestAnimationFrame(() => autoScrollStep(state));
}

function autoScrollStep(state) {
  state.autoFrame = 0;
  if (drag !== state || !state.active) return;
  const y = state.lastClientY;
  let delta = 0;
  if (y < AUTO_SCROLL_EDGE) delta = -Math.ceil((AUTO_SCROLL_EDGE - y) / 4);
  else if (y > window.innerHeight - AUTO_SCROLL_EDGE) {
    delta = Math.ceil((y - (window.innerHeight - AUTO_SCROLL_EDGE)) / 4);
  }
  delta = Math.max(-16, Math.min(16, delta));
  if (!delta) return;
  const before = window.scrollY;
  window.scrollBy(0, delta);
  if (window.scrollY !== before) positionDraggingRow(state, y);
  if (drag === state && state.active) {
    state.autoFrame = requestAnimationFrame(() => autoScrollStep(state));
  }
}

function onHandlePointerUp(state, event) {
  if (drag !== state || event.pointerId !== state.pointerId) return;
  if (!state.active) {
    stopDrag();
    return;
  }
  if (event.cancelable) event.preventDefault();
  // The lifted row is absolutely positioned but stays at its original DOM
  // index, so read the order from the placeholder and every other row only.
  const orderedIds = Array.from(list.children)
    .filter((child) => child === state.placeholder || (child.classList.contains('item-row') && child !== state.row))
    .map((child) => (child === state.placeholder ? state.id : child.dataset.id));
  const next = orderedIds.map((id) => items.find((item) => item.id === id)).filter(Boolean);
  const changed = next.length === items.length && next.some((item, index) => item.id !== items[index].id);
  stopDrag();
  if (changed) onReorder(next, state.id);
  else focusDragHandle(state.id);
}

function stopDrag({ restoreFocus = false } = {}) {
  const state = drag;
  if (!state) return;
  drag = null;
  const { row, handle, placeholder } = state;
  if (state.autoFrame) cancelAnimationFrame(state.autoFrame);
  window.removeEventListener('pointermove', state.onMove);
  window.removeEventListener('pointerup', state.onUp);
  window.removeEventListener('pointercancel', state.onCancel);
  window.removeEventListener('blur', state.onBlur);
  window.removeEventListener('scroll', state.onScroll);
  handle.removeEventListener('lostpointercapture', state.onLost);
  if (state.active) {
    document.removeEventListener('selectstart', state.onSelectStart);
    row.classList.remove('is-dragging');
    row.style.removeProperty('width');
    row.style.removeProperty('height');
    row.style.removeProperty('transform');
    placeholder?.remove();
    list.classList.remove('is-sorting');
    clearTextSelection();
  }
  try {
    if (handle.hasPointerCapture(state.pointerId)) handle.releasePointerCapture(state.pointerId);
  } catch {
    /* The handle may already be disconnected after a storage refresh. */
  }
  if (restoreFocus) focusDragHandle(state.id);
}

function showStatus(message, isError = false) {
  clearTimeout(statusTimer);
  pageStatus.textContent = message;
  pageStatus.classList.toggle('error', isError);
  if (message && !isError) {
    statusTimer = setTimeout(() => {
      if (pageStatus.textContent === message) pageStatus.textContent = '';
    }, 2000);
  }
}

function enqueue(task) {
  const run = async () => {
    try {
      return await task();
    } catch (error) {
      console.error('Unable to save quick searches:', error);
      showStatus(text('quickSearchSaveError', '無法儲存快捷搜尋，請再試一次。'), true);
      return undefined;
    }
  };
  const pending = queue.then(run, run);
  queue = pending.then(() => undefined, () => undefined);
  return pending;
}

function replaceItem(id, updater) {
  let found = false;
  const next = items.map((item) => {
    if (item.id !== id) return item;
    found = true;
    return updater(item);
  });
  return found ? next : null;
}

function onRemove(id) {
  enqueue(async () => {
    const previous = items;
    const next = previous.filter((item) => item.id !== id);
    if (next.length === previous.length) return;
    items = next;
    render();
    showStatus(text('quickSearchBusy', '正在儲存…'));
    try {
      items = await writeQuickSearches(next);
      showStatus('');
    } catch (error) {
      items = previous;
      render();
      throw error;
    }
  });
}

function onReorder(next, id, { reveal = false } = {}) {
  enqueue(async () => {
    const previous = items;
    items = next;
    render();
    const handle = findDragHandle(id);
    handle?.focus({ preventScroll: true });
    if (reveal) handle?.closest('.item-row')?.scrollIntoView({ block: 'nearest' });
    showStatus(text('quickSearchBusy', '正在儲存…'));
    try {
      items = await writeQuickSearches(next);
      showStatus('');
    } catch (error) {
      items = previous;
      render();
      findDragHandle(id)?.focus({ preventScroll: true });
      throw error;
    }
  });
}

function onRestoreDefaults() {
  enqueue(async () => {
    const previous = items;
    showStatus(text('quickSearchBusy', '正在儲存…'));
    try {
      items = await writeQuickSearches(getDefaultQuickSearches(uiLang()));
      render();
      showStatus('');
    } catch (error) {
      items = previous;
      render();
      throw error;
    }
  });
}

function autoGrowPrompt() {
  promptInput.style.height = 'auto';
  // scrollHeight excludes borders; the textarea uses border-box.
  const borders = promptInput.offsetHeight - promptInput.clientHeight;
  const desired = promptInput.scrollHeight + (borders || 4);
  const next = Math.min(Math.max(desired, 47), PROMPT_MAX_HEIGHT);
  promptInput.style.height = `${next}px`;
  promptInput.style.overflowY = desired > PROMPT_MAX_HEIGHT ? 'auto' : 'hidden';
}

function openDialog(mode, id, trigger) {
  if (!loaded) return;
  const item = mode === 'edit' ? items.find((entry) => entry.id === id) : null;
  if (mode === 'edit' && !item) return;
  modal = { mode, id: id ?? null, trigger: trigger || null };
  dialogTitle.textContent = mode === 'edit'
    ? text('quickSearchDialogEdit', '編輯快捷搜尋')
    : text('quickSearchDialogAdd', '新增快捷搜尋');
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  nameInput.value = item?.name ?? '';
  promptInput.value = item?.prompt ?? '';
  linkInput.checked = item?.attachPageLink === true;
  noShotInput.checked = item?.noScreenshot === true;
  clearFieldError(nameInput, nameError);
  clearFieldError(promptInput, promptError);
  dialogError.hidden = true;
  dialogError.textContent = '';
  dialogDone.disabled = false;
  dialogCancel.disabled = false;
  scrim.hidden = false;
  autoGrowPrompt();
  nameInput.focus({ preventScroll: true });
}

function closeDialog() {
  if (!modal) return;
  const restoreTo = findRestoreTarget();
  modal = null;
  scrim.hidden = true;
  restoreTo.focus({ preventScroll: true });
}

function findRestoreTarget() {
  const trigger = modal?.trigger;
  if (trigger === addItem || !trigger) return addItem;
  if (modal.mode === 'edit' && trigger.id) {
    const control = Array.from(list.querySelectorAll('[data-action="edit"]')).find(
      (node) => node.closest('.item-row')?.dataset.id === trigger.id,
    );
    if (control) return control;
  }
  return addItem;
}

function focusAfterSave(saved) {
  let target = addItem;
  if (saved.mode === 'edit' && saved.trigger?.id) {
    target = Array.from(list.querySelectorAll('[data-action="edit"]')).find(
      (node) => node.closest('.item-row')?.dataset.id === saved.trigger.id,
    ) || addItem;
  }
  target.focus({ preventScroll: true });
}

function onDocumentKeyDown(event) {
  if (event.key === 'Escape' && drag) {
    event.preventDefault();
    event.stopPropagation();
    stopDrag({ restoreFocus: true });
    return;
  }
  if (!modal) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeDialog();
  }
}

function setFieldError(input, errorNode, message) {
  input.classList.add('invalid');
  input.setAttribute('aria-invalid', 'true');
  errorNode.textContent = message;
  errorNode.hidden = false;
}

function clearFieldError(input, errorNode) {
  input.classList.remove('invalid');
  input.removeAttribute('aria-invalid');
  errorNode.textContent = '';
  errorNode.hidden = true;
}

function validateDialog() {
  let firstInvalid = null;
  const name = nameInput.value.trim();
  const prompt = promptInput.value.trim();
  clearFieldError(nameInput, nameError);
  clearFieldError(promptInput, promptError);

  if (!name) {
    setFieldError(nameInput, nameError, text('quickSearchNameRequired', '請輸入名稱。'));
    firstInvalid = nameInput;
  } else if (Array.from(name).length > QUICK_SEARCH_NAME_MAX) {
    setFieldError(nameInput, nameError, text('quickSearchNameTooLong', '名稱最多 24 個字。'));
    firstInvalid = nameInput;
  }
  if (!prompt) {
    setFieldError(promptInput, promptError, text('quickSearchPromptRequired', '請輸入提示詞。'));
    firstInvalid = firstInvalid || promptInput;
  } else if (Array.from(prompt).length > QUICK_SEARCH_PROMPT_MAX) {
    setFieldError(
      promptInput,
      promptError,
      text('quickSearchPromptTooLong', '提示詞最多 4000 個字。'),
    );
    firstInvalid = firstInvalid || promptInput;
  }
  if (firstInvalid) {
    firstInvalid.focus({ preventScroll: true });
    return null;
  }
  return {
    name,
    prompt,
    attachPageLink: linkInput.checked,
    noScreenshot: noShotInput.checked,
  };
}

function saveDialog() {
  if (!modal || dialogDone.disabled) return;
  const values = validateDialog();
  if (!values) return;
  const current = modal;
  dialogDone.disabled = true;
  dialogCancel.disabled = true;
  dialogError.hidden = true;
  dialogError.textContent = '';

  enqueue(async () => {
    const previous = items;
    let next;
    if (current.mode === 'edit') {
      next = replaceItem(current.id, (item) => ({ ...item, ...values, id: item.id }));
      if (!next) {
        if (modal === current) {
          dialogDone.disabled = false;
          dialogCancel.disabled = false;
        }
        return;
      }
    } else {
      next = [
        ...previous,
        {
          id: newQuickSearchId(),
          ...values,
          builtIn: false,
        },
      ];
    }
    try {
      const saved = await writeQuickSearches(next);
      items = saved;
      render();
      if (modal === current) {
        modal = null;
        scrim.hidden = true;
        focusAfterSave(current);
      }
      showStatus('');
    } catch (error) {
      // Keep the dialog open with the typed values so the user can retry.
      if (modal === current) {
        dialogDone.disabled = false;
        dialogCancel.disabled = false;
        dialogError.textContent = text('quickSearchSaveError', '無法儲存快捷搜尋，請再試一次。');
        dialogError.hidden = false;
      }
      throw error;
    }
  });
}
