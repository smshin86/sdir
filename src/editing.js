// WebView native undo is document-wide. Keep text undo local and file undo in Rust.
if (!window.__sdirTextUndoInstalled) {
  window.__sdirTextUndoInstalled = true;
  const edits = new WeakMap();
  const replaying = new WeakSet();
  const textInput = target => target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement && ['text', 'search', 'url', 'tel', 'password'].includes(target.type));
  const stateFor = input => {
    let state = edits.get(input);
    if (!state || state.current !== input.value) {
      state = { current: input.value, undo: [], redo: [] };
      edits.set(input, state);
    }
    return state;
  };
  // Marked fields send their draft to Rust once the browser commits it.
  const imeInput = input => textInput(input) && input.hasAttribute('data-ime-commit');
  const composing = new WeakMap();
  const recordInput = input => {
    let state = edits.get(input);
    if (!state) {
      state = stateFor(input);
    } else if (!replaying.has(input) && state.current === input.value) {
      return;
    } else if (!replaying.has(input)) {
      state.undo.push(state.current);
      if (state.undo.length > 64) state.undo.shift();
      state.redo = [];
    }
    state.current = input.value;
    if (imeInput(input)) input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  document.addEventListener('compositionstart', event => {
    const input = event.target;
    if (!imeInput(input)) return;
    const state = stateFor(input);
    composing.set(input, {value: state.current, start: input.selectionStart, end: input.selectionEnd});
  }, true);
  document.addEventListener('compositionend', event => {
    const input = event.target;
    const draft = composing.get(input);
    if (!draft) return;
    const cancelled = event.data === '';
    queueMicrotask(() => {
      if (composing.get(input) !== draft) return;
      composing.delete(input);
      if (!input.isConnected) return;
      // Cancelling a composition that replaced selected text can leave that selection deleted.
      if (cancelled && input.value !== draft.value) {
        input.value = draft.value;
        input.setSelectionRange(draft.start, draft.end);
      }
      recordInput(input);
    });
  }, true);
  document.addEventListener('focusin', event => {
    if (textInput(event.target) && event.target.closest('.app')) stateFor(event.target);
  }, true);
  document.addEventListener('input', event => {
    const input = event.target;
    if (!textInput(input) || !input.closest('.app')) return;
    if (imeInput(input) && (event.isComposing || composing.has(input))) return;
    recordInput(input);
  }, true);
  document.addEventListener('change', event => {
    if (composing.has(event.target)) event.stopPropagation();
  }, true);
  document.addEventListener('submit', event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-ime-submit')) return;
    if (composing.has(form.querySelector('[data-ime-commit]'))) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
  document.addEventListener('keydown', event => {
    const target = event.target;
    if (imeInput(target) && (event.isComposing || composing.has(target) || event.keyCode === 229)) {
      // Let the native IME handle the key without invoking an SDIR shortcut.
      event.stopPropagation();
      return;
    }
    const mac = target.closest('.app')?.dataset.os === 'macOS';
    const command = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (event.isComposing || !command || event.altKey ||
      !['z', 'y'].includes(event.key.toLowerCase()) || !event.target.closest('.app')) return;
    // Must run synchronously, before Chromium executes its native editing command.
    event.preventDefault();
    const input = event.target;
    if (!textInput(input)) return;
    const state = stateFor(input);
    const redo = event.key.toLowerCase() === 'y' || event.shiftKey;
    const from = redo ? state.redo : state.undo;
    const to = redo ? state.undo : state.redo;
    if (!from.length) return;
    to.push(state.current);
    const value = from.pop();
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    replaying.add(input);
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
    state.current = value;
    input.setSelectionRange(value.length, value.length);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: redo ? 'historyRedo' : 'historyUndo' }));
    replaying.delete(input);
  }, true);
}
