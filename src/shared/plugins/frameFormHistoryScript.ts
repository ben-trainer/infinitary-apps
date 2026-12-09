/**
 * Trusted bridge code for undoing and redoing a card body's form selections
 * (docs/card-authoring.md, "Questions in the body"), spliced into
 * `FRAME_FORM_SCRIPT` (./frameFormScript.ts) where it reads the form's own
 * helpers.
 *
 * Browsers keep undo history only for text editing, so pressing Ctrl+Z (or
 * Cmd+Z on macOS) while answering radios, checkboxes or selects either does
 * nothing or silently reverts an unfocused text field elsewhere in the card.
 * This tracks per-question diffs of non-text selection controls (radios,
 * checkboxes, selects, range and color inputs, plus each question's touched
 * state) and steps them back or forward on Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y
 * (Cmd+Z / Cmd+Shift+Z on macOS), while leaving native text undo untouched
 * whenever focus is inside a text-editing control.
 */
export const FRAME_FORM_HISTORY_SCRIPT = `  var FORM_HISTORY_STEPS = 200;
  function isSelectionControl(control) {
    if (!control || !control.name || control.disabled) return false;
    var kind = kindOf(control);
    if (kind === "radio" || kind === "checkbox" || kind === "select") return true;
    return kind === "text" && !takesWords(control);
  }
  function isTextEditingTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    if (takesWords(target)) return true;
    return Boolean(target.closest && target.closest('[contenteditable=""], [contenteditable="true"], [role="textbox"]'));
  }
  function isMacKeySystem() {
    if (form.keySystem) return form.keySystem === "mac";
    var platform = navigator.platform || navigator.userAgent || "";
    return /Mac|iPhone|iPad|iPod/i.test(platform);
  }
  function formHistoryLetter(event) {
    if (typeof event.key === "string" && /^[a-z]$/i.test(event.key)) return event.key.toLowerCase();
    var match = typeof event.code === "string" ? /^Key([A-Z])$/.exec(event.code) : null;
    return match ? match[1].toLowerCase() : "";
  }
  function formHistoryDirection(event) {
    if (event.isComposing || event.keyCode === 229 || event.altKey) return "";
    var letter = formHistoryLetter(event);
    if (isMacKeySystem()) {
      if (!event.metaKey || event.ctrlKey || letter !== "z") return "";
      return event.shiftKey ? "redo" : "undo";
    }
    if (!event.ctrlKey || event.metaKey) return "";
    if (letter === "z") return event.shiftKey ? "redo" : "undo";
    if (letter === "y" && !event.shiftKey) return "redo";
    return "";
  }
  function hasSelectionControls() {
    if (form.history.undo.length > 0 || form.history.redo.length > 0) return true;
    var current = form.history.current;
    if (!current) return false;
    for (var name in current) {
      if (Object.prototype.hasOwnProperty.call(current, name)) return true;
    }
    return false;
  }
  function captureSelectionState() {
    var state = {};
    var controls = document.querySelectorAll("input[name], select[name]");
    for (var i = 0; i < controls.length; i++) {
      var control = controls[i];
      if (!isSelectionControl(control)) continue;
      var name = control.name;
      var entry = state[name];
      if (!entry) entry = state[name] = { touched: form.touched[name] === true, items: [] };
      var kind = kindOf(control);
      if (kind === "radio" || kind === "checkbox") {
        entry.items.push({ el: control, kind: kind, checked: control.checked });
      } else if (kind === "select") {
        var selected = [];
        for (var j = 0; j < control.options.length; j++) selected.push(control.options[j].selected);
        entry.items.push({ el: control, kind: "select", selected: selected });
      } else {
        entry.items.push({ el: control, kind: "value", value: control.value });
      }
    }
    return state;
  }
  function sameQuestionState(a, b) {
    if (a.touched !== b.touched || a.items.length !== b.items.length) return false;
    for (var i = 0; i < a.items.length; i++) {
      var left = a.items[i];
      var right = b.items[i];
      if (left.el !== right.el || left.kind !== right.kind) return false;
      if (left.kind === "radio" || left.kind === "checkbox") {
        if (left.checked !== right.checked) return false;
      } else if (left.kind === "select") {
        if (left.selected.length !== right.selected.length) return false;
        for (var j = 0; j < left.selected.length; j++) {
          if (left.selected[j] !== right.selected[j]) return false;
        }
      } else if (left.value !== right.value) {
        return false;
      }
    }
    return true;
  }
  function initSelectionHistory() {
    form.history.undo = [];
    form.history.redo = [];
    form.history.current = captureSelectionState();
  }
  function syncSelectionBaseline() {
    form.history.current = captureSelectionState();
  }
  function syncAddedSelectionState() {
    if (!form.history.current) return;
    var current = captureSelectionState();
    for (var name in current) {
      if (!Object.prototype.hasOwnProperty.call(form.history.current, name)) {
        form.history.current[name] = current[name];
      }
    }
  }
  function recordSelectionChange(event) {
    if (!form.on || form.filling || form.batching || form.locked) return;
    // Range sliders fire input on every drag step; record one step on change.
    if (event && event.type === "input" && event.target && event.target.tagName === "INPUT" && event.target.type === "range") return;
    var prev = form.history.current;
    if (!prev) {
      form.history.current = captureSelectionState();
      return;
    }
    var next = captureSelectionState();
    var before = {};
    var after = {};
    var changed = false;
    for (var name in next) {
      if (!Object.prototype.hasOwnProperty.call(prev, name)) {
        prev[name] = next[name];
        continue;
      }
      if (!sameQuestionState(prev[name], next[name])) {
        before[name] = prev[name];
        after[name] = next[name];
        changed = true;
      }
    }
    if (!changed) return;
    form.history.undo.push({ before: before, after: after });
    if (form.history.undo.length > FORM_HISTORY_STEPS) form.history.undo.shift();
    form.history.redo = [];
    form.history.current = next;
  }
  function applySelectionSnapshot(snapshot, fromParent) {
    var touchedControls = [];
    var focusTarget = null;
    var fallbackFocus = null;
    for (var name in snapshot) {
      if (!Object.prototype.hasOwnProperty.call(snapshot, name)) continue;
      var entry = snapshot[name];
      if (entry.touched) form.touched[name] = true;
      else delete form.touched[name];
      delete form.unshown[name];
      for (var i = 0; i < entry.items.length; i++) {
        var item = entry.items[i];
        var el = item.el;
        if (!el || !el.isConnected || el.disabled) continue;
        var changed = false;
        if (item.kind === "radio" || item.kind === "checkbox") {
          if (el.checked !== item.checked) {
            el.checked = item.checked;
            changed = true;
            if (item.checked && !focusTarget && !boxless(el)) focusTarget = el;
            else if (!fallbackFocus && !boxless(el)) fallbackFocus = el;
          }
        } else if (item.kind === "select") {
          if (!el.multiple) {
            var targetIndex = item.selected.indexOf(true);
            if (el.selectedIndex !== targetIndex) {
              el.selectedIndex = targetIndex;
              changed = true;
            }
          } else {
            for (var j = 0; j < el.options.length && j < item.selected.length; j++) {
              if (el.options[j].selected !== item.selected[j]) {
                el.options[j].selected = item.selected[j];
                changed = true;
              }
            }
          }
          if (changed && !focusTarget && !boxless(el)) focusTarget = el;
        } else if (item.kind === "value") {
          if (el.value !== item.value) {
            el.value = item.value;
            changed = true;
            if (!focusTarget && !boxless(el)) focusTarget = el;
          }
        }
        if (changed) touchedControls.push(el);
      }
    }
    form.filling = true;
    try {
      touchedControls.forEach(function (control) {
        control.dispatchEvent(new Event("input", { bubbles: true }));
        control.dispatchEvent(new Event("change", { bubbles: true }));
      });
    } finally {
      form.filling = false;
    }
    dressForm();
    readForm();
    form.history.current = captureSelectionState();
    if (!fromParent && document.hasFocus() && !visual.on) {
      var nextFocus = focusTarget || fallbackFocus;
      if (nextFocus && nextFocus.isConnected && !nextFocus.disabled && !boxless(nextFocus)) {
        nextFocus.focus({ preventScroll: true });
      }
    }
  }
  function stepFormHistory(direction, fromParent) {
    if (!form.on || form.locked) return false;
    var entry;
    if (direction === "undo") {
      if (form.history.undo.length === 0) return false;
      entry = form.history.undo.pop();
      form.history.redo.push(entry);
      applySelectionSnapshot(entry.before, fromParent);
      return true;
    }
    if (direction === "redo") {
      if (form.history.redo.length === 0) return false;
      entry = form.history.redo.pop();
      form.history.undo.push(entry);
      applySelectionSnapshot(entry.after, fromParent);
      return true;
    }
    return false;
  }
  // Registered on window in bubble phase inside startForm(), after the body's
  // own scripts have registered their document/window listeners: undo or redo
  // form selection changes when focus is outside text-editing controls,
  // preventing Chromium from silently reverting an unfocused text input
  // elsewhere on the card.
  function handleFormHistoryKey(event) {
    if (!form.on || form.locked || event.defaultPrevented) return;
    var direction = formHistoryDirection(event);
    if (!direction) return;
    if (isTextEditingTarget(event.target)) return;
    if (!hasSelectionControls()) return;
    event.preventDefault();
    stepFormHistory(direction, false);
  }`;
