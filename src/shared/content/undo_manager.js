/**
 * SpaceFix V1 - Undo Manager Module (Audited)
 * Implements an atomic single-step Backspace-to-undo state machine.
 *
 * Fixes:
 * - [HIGH-01]: Atomically removes the trailing phantom space on undo.
 * - [CRIT-03]: Supports contenteditable elements cleanly; never calls preventDefault on failure.
 */

const _getUndoTokenUtils = () =>
  globalThis.SpaceFix?.TokenUtils || (typeof require === "function" ? require("./dom/token_utils.js") : null);

function _dispatchUndoInputEvent(target, data) {
  if (!target || typeof target.dispatchEvent !== "function") return;
  try {
    const evt = typeof InputEvent !== "undefined"
      ? new InputEvent("input", { bubbles: true, cancelable: false, inputType: "historyUndo", data })
      : (typeof Event !== "undefined" ? new Event("input", { bubbles: true }) : { type: "input", bubbles: true });
    target.dispatchEvent(evt);
  } catch (_) {}
}

function _collapseCaret(node, offset) {
  const sel = globalThis.getSelection ? globalThis.getSelection() : null;
  if (!sel) return;
  if (node && typeof node.nodeValue === "string" && typeof document !== "undefined" && document.createRange) {
    const clamped = Math.max(0, Math.min(offset, node.nodeValue.length));
    const range = document.createRange();
    range.setStart(node, clamped);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }
  if (typeof sel.collapseToEnd === "function" && sel.rangeCount > 0) {
    sel.collapseToEnd();
  }
}

class UndoManager {
  constructor() {
    this.state = null;
  }

  /**
   * Records an auto-correction event into the undo buffer.
   * @param {HTMLElement} element
   * @param {string} originalWord
   * @param {string} replacedWord
   * @param {number} startIndex
   * @param {number} endIndex
   * @param {boolean} [isContentEditable=false]
   * @param {Object} [ceExtracted=null]
   * @param {string|null} [strategy=null]
   */
  record(element, originalWord, replacedWord, startIndex, endIndex, isContentEditable = false, ceExtracted = null, strategy = null) {
    this.state = {
      element,
      originalWord,
      replacedWord,
      startIndex,
      endIndex,
      trailingPunct: ceExtracted?.trailingPunct || "",
      isContentEditable,
      ceExtracted,
      strategy,
      timestamp: Date.now()
    };
  }

  /**
   * Checks if an undo operation is currently valid for the given element.
   * @param {HTMLElement} element
   * @returns {boolean}
   */
  canUndo(element) {
    if (!this.state) return false;
    if (this.state.element !== element) return false;
    return true;
  }

  /**
   * Isolated Strategy A / B undo for ContentEditable targets.
   * @private
   */
  _undoContentEditable(element) {
    const { originalWord, startIndex, replacedWord, trailingPunct, ceExtracted, strategy } = this.state;
    const expectedPunct = trailingPunct || "";
    const restoredFull = originalWord + expectedPunct;
    const tokenUtils = _getUndoTokenUtils();
    const hostContainer = tokenUtils ? tokenUtils.findContentEditableHost(element) : element;
    const effectiveStrategy = strategy || (ceExtracted?.range && typeof document?.execCommand === "function" ? "execCommand" : "domTextNode");

    try {
      // Strategy A: native execCommand('undo') + frame verification + selection collapse
      if (effectiveStrategy === "execCommand" && typeof document !== "undefined" && typeof document.execCommand === "function") {
        const sel = globalThis.getSelection ? globalThis.getSelection() : null;
        let success = document.execCommand("undo", false, null);
        if (!success) {
          this.clear();
          return false;
        }

        const node = (ceExtracted?.textNode && ceExtracted.textNode.isConnected !== false)
          ? ceExtracted.textNode
          : sel?.anchorNode;

        if (node && typeof node.nodeValue === "string") {
          let val = node.nodeValue;
          // If browser kept Spacebar as a separate undo frame, only the space popped first
          if (val.slice(startIndex, startIndex + replacedWord.length) === replacedWord) {
            document.execCommand("undo", false, null);
            val = node.nodeValue || "";
          }

          // Fallback sync if host editor still holds replacedWord
          if (val.slice(startIndex, startIndex + replacedWord.length) === replacedWord) {
            let endPos = startIndex + replacedWord.length + expectedPunct.length;
            if (val.charAt(endPos) === " ") endPos += 1;
            node.nodeValue = val.slice(0, startIndex) + restoredFull + val.slice(endPos);
            _dispatchUndoInputEvent(hostContainer, restoredFull);
            _collapseCaret(node, startIndex + restoredFull.length);
            this.clear();
            return true;
          }

          // Strip any lingering uncoalesced trailing space after originalWord + punct
          const afterRestored = startIndex + restoredFull.length;
          if (val.slice(startIndex, afterRestored) === restoredFull && val.charAt(afterRestored) === " ") {
            let deletedViaExec = false;
            if (sel && document.createRange && typeof document.execCommand === "function") {
              const delRange = document.createRange();
              delRange.setStart(node, afterRestored);
              delRange.setEnd(node, afterRestored + 1);
              sel.removeAllRanges();
              sel.addRange(delRange);
              deletedViaExec = Boolean(document.execCommand("delete", false, null));
            }
            if (!deletedViaExec && node.nodeValue.charAt(afterRestored) === " ") {
              node.nodeValue = node.nodeValue.slice(0, afterRestored) + node.nodeValue.slice(afterRestored + 1);
              _dispatchUndoInputEvent(hostContainer, restoredFull);
            }
          }

          _collapseCaret(node, afterRestored);
        } else if (sel && typeof sel.collapseToEnd === "function" && sel.rangeCount > 0) {
          sel.collapseToEnd();
        }

        this.clear();
        return true;
      }

      // Strategy B: direct TextNode undo — never invokes document.execCommand('undo')
      if (ceExtracted && ceExtracted.textNode) {
        const node = ceExtracted.textNode;
        const currentVal = node.nodeValue || "";

        if (currentVal.slice(startIndex, startIndex + replacedWord.length) !== replacedWord) {
          this.clear();
          return false;
        }
        if (expectedPunct) {
          const actualPunct = currentVal.slice(
            startIndex + replacedWord.length,
            startIndex + replacedWord.length + expectedPunct.length
          );
          if (actualPunct !== expectedPunct) {
            this.clear();
            return false;
          }
        }

        let endPos = startIndex + replacedWord.length + expectedPunct.length;
        if (currentVal.charAt(endPos) === " ") {
          endPos += 1;
        }

        node.nodeValue = currentVal.slice(0, startIndex) + restoredFull + currentVal.slice(endPos);
        _collapseCaret(node, startIndex + restoredFull.length);
        _dispatchUndoInputEvent(hostContainer, originalWord);

        this.clear();
        return true;
      }
    } catch {
      this.clear();
      return false;
    }

    this.clear();
    return false;
  }

  /**
   * Executes the atomic undo.
   * Returns true ONLY if the text was actually restored.
   *
   * @param {HTMLElement} element
   * @returns {boolean}
   */
  undo(element) {
    if (!this.canUndo(element)) {
      return false;
    }

    if (this.state.isContentEditable) {
      return this._undoContentEditable(element);
    }

    const { originalWord, startIndex, replacedWord, trailingPunct } = this.state;

    // Standard Input / Textarea Path
    const currentVal = element.value || "";
    const sliceAtPos = currentVal.slice(startIndex, startIndex + replacedWord.length);

    if (sliceAtPos !== replacedWord) {
      this.clear();
      return false;
    }

    const expectedPunct = trailingPunct || "";
    if (expectedPunct) {
      const actualPunct = currentVal.slice(
        startIndex + replacedWord.length,
        startIndex + replacedWord.length + expectedPunct.length
      );
      if (actualPunct !== expectedPunct) {
        this.clear();
        return false;
      }
    }

    // Fix [HIGH-01] & [BUG-RT-02]: Strip trailing punctuation + space inserted on spacebar keydown
    let endPos = startIndex + replacedWord.length + expectedPunct.length;
    if (currentVal.charAt(endPos) === " ") {
      endPos += 1; // Atomically remove the space created on spacebar keydown!
    }

    const restoredText = originalWord + expectedPunct;
    const newPos = startIndex + restoredText.length;

    if (typeof element.setRangeText === "function") {
      element.setRangeText(restoredText, startIndex, endPos, "end");
    } else {
      element.value = currentVal.slice(0, startIndex) + restoredText + currentVal.slice(endPos);
    }
    element.selectionStart = newPos;
    element.selectionEnd = newPos;

    if (typeof Event !== "undefined") {
      element.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (typeof element.dispatchEvent === "function") {
      element.dispatchEvent({ type: "input", bubbles: true });
    }

    this.clear();
    return true;
  }

  /**
   * Purges the active undo state.
   */
  clear() {
    this.state = null;
  }
}

globalThis.SpaceFix = globalThis.SpaceFix || globalThis.SpellCorrector || {};
globalThis.SpellCorrector = globalThis.SpaceFix;
globalThis.SpaceFix.UndoManager = UndoManager;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { UndoManager };
}
