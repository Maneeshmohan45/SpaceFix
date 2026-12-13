/**
 * SpaceFix V1 / Phase 3B - Standard Input Handler Module (Audited)
 * Handles word extraction and atomic text replacement for <input> and <textarea>.
 */

const _InputTokenUtils = globalThis.SpaceFix?.TokenUtils || (typeof require === "function" ? require("./token_utils.js") : null);

class StandardInputHandler {
  /**
   * Extracts the word immediately preceding the cursor, skipping trailing punctuation,
   * URLs, code identifiers, and mixed Unicode/accented tokens via shared TokenUtils.
   *
   * @param {HTMLInputElement|HTMLTextAreaElement} element
   * @returns {{ word: string, startIndex: number, endIndex: number, trailingPunct?: string } | null}
   */
  extractPrecedingWord(element) {
    if (!element || typeof element.selectionStart !== "number") {
      return null;
    }
    if (!_InputTokenUtils) {
      return null;
    }
    return _InputTokenUtils.extractPrecedingTokenSpan(element.value || "", element.selectionStart);
  }

  /**
   * Replaces the target word with the replacement word in-place,
   * cleanly setting the cursor to the end of the new word (past any trailing punctuation).
   *
   * @param {HTMLInputElement|HTMLTextAreaElement} element
   * @param {string} replacementWord
   * @param {number} startIndex
   * @param {number} endIndex
   * @param {string} [trailingPunct=""]
   * @returns {boolean} True if successfully replaced
   */
  replaceWord(element, replacementWord, startIndex, endIndex, trailingPunct = "") {
    if (!element || typeof replacementWord !== "string") {
      return false;
    }

    const finalPos = startIndex + replacementWord.length + (trailingPunct ? trailingPunct.length : 0);

    if (typeof element.setRangeText === "function") {
      element.setRangeText(replacementWord, startIndex, endIndex, "end");
      element.selectionStart = finalPos;
      element.selectionEnd = finalPos;
    } else {
      const val = element.value || "";
      element.value = val.slice(0, startIndex) + replacementWord + val.slice(endIndex);
      element.selectionStart = finalPos;
      element.selectionEnd = finalPos;
    }

    if (typeof InputEvent !== "undefined") {
      element.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: false,
          inputType: "insertReplacementText",
          data: replacementWord
        })
      );
    } else if (typeof Event !== "undefined") {
      element.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (typeof element.dispatchEvent === "function") {
      element.dispatchEvent({ type: "input", bubbles: true });
    }

    return true;
  }
}

globalThis.SpaceFix = globalThis.SpaceFix || globalThis.SpellCorrector || {};
globalThis.SpellCorrector = globalThis.SpaceFix;
globalThis.SpaceFix.StandardInputHandler = StandardInputHandler;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { StandardInputHandler };
}
