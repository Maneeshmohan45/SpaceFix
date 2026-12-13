/**
 * SpaceFix Phase 3B - ContentEditable Adapter
 * Shares TokenUtils safety guards with input/textarea and handles rich-text DOM strategies.
 */

const _CETokenUtils = globalThis.SpaceFix?.TokenUtils || (typeof require === "function" ? require("./token_utils.js") : null);
const _BLOCK_TAG_NAMES = new Set(["P", "DIV", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "SECTION", "ARTICLE", "HEADER", "FOOTER", "BODY", "PRE"]);

function _getNodeText(node) {
  if (!node) return "";
  if (node.nodeType === 3) return node.nodeValue || "";
  if (typeof node.textContent === "string") return node.textContent;
  if (Array.isArray(node.childNodes)) {
    return node.childNodes.map(_getNodeText).join("");
  }
  return "";
}

function _findAdjacentSiblingBoundaryChar(node, direction, hostElement) {
  let cur = node;
  while (cur) {
    let sib = direction === "prev" ? cur.previousSibling : cur.nextSibling;
    while (sib) {
      const sibTag = sib.tagName ? sib.tagName.toUpperCase() : "";
      if (sibTag === "BR" || _BLOCK_TAG_NAMES.has(sibTag)) {
        return "";
      }
      const txt = _getNodeText(sib);
      if (txt.length > 0) {
        return direction === "prev" ? txt.charAt(txt.length - 1) : txt.charAt(0);
      }
      sib = direction === "prev" ? sib.previousSibling : sib.nextSibling;
    }
    const parent = cur.parentElement;
    if (!parent || parent === hostElement) break;
    const tag = parent.tagName ? parent.tagName.toUpperCase() : "";
    if (_BLOCK_TAG_NAMES.has(tag)) break;
    cur = parent;
  }
  return "";
}

class ContentEditableAdapter {
  constructor(options = {}) {
    this.name = "ContentEditableAdapter";
    this.experimental = true;
  }

  /**
   * Checks if an element is a rich-text contenteditable surface (`""`, `"true"`, `"plaintext-only"`).
   * @param {HTMLElement} element
   * @returns {boolean}
   */
  isContentEditable(element) {
    if (_CETokenUtils) {
      return _CETokenUtils.isContentEditableElement(element);
    }
    if (!element) return false;
    return Boolean(element.isContentEditable || element.getAttribute?.("contenteditable") === "true");
  }

  /**
   * Extracts the word token immediately preceding the cursor in a contenteditable node.
   * Enforces URL, delimiter, trailing-punctuation, Unicode boundary, and split-span safety.
   *
   * @param {HTMLElement} activeElement
   * @returns {{ word: string, textNode: Text, startIndex: number, endIndex: number, range: Range, trailingPunct?: string } | null}
   */
  extractPrecedingWord(activeElement) {
    const sel = globalThis.getSelection ? globalThis.getSelection() : null;
    if (!sel || !sel.isCollapsed || sel.rangeCount === 0) {
      return null;
    }

    const range = sel.getRangeAt(0);
    let node = range.startContainer;
    let offset = range.startOffset;

    if (node && node.nodeType === 1 && node.childNodes && node.childNodes.length > 0) {
      if (offset <= 0) {
        return null;
      }
      const child = node.childNodes[offset - 1];
      if (child && child.nodeType === 3) {
        node = child;
        offset = node.nodeValue ? node.nodeValue.length : 0;
      }
    }

    if (!node || node.nodeType !== 3) {
      return null;
    }

    const text = node.nodeValue || "";
    const extracted = _CETokenUtils ? _CETokenUtils.extractPrecedingTokenSpan(text, offset) : null;
    if (!extracted) {
      return null;
    }

    const host = _CETokenUtils ? _CETokenUtils.findContentEditableHost(activeElement) : activeElement;
    // Guard split inline spans/nodes (e.g. <span>spe</span><span>ling</span>) on both boundaries
    if (extracted.startIndex === 0) {
      const leftChar = _findAdjacentSiblingBoundaryChar(node, "prev", host);
      if (leftChar && _CETokenUtils.isUnicodeLetter(leftChar)) {
        return null;
      }
    }
    if (offset === text.length) {
      const rightChar = _findAdjacentSiblingBoundaryChar(node, "next", host);
      if (rightChar && _CETokenUtils.isUnicodeLetter(rightChar)) {
        return null;
      }
    }

    let wordRange = null;
    if (typeof document !== "undefined" && document.createRange) {
      wordRange = document.createRange();
      wordRange.setStart(node, extracted.startIndex);
      wordRange.setEnd(node, extracted.endIndex);
    }

    const result = {
      word: extracted.word,
      textNode: node,
      startIndex: extracted.startIndex,
      endIndex: extracted.endIndex,
      range: wordRange
    };
    if (extracted.trailingPunct) {
      result.trailingPunct = extracted.trailingPunct;
    }
    return result;
  }

  /**
   * Attempts replacement using Strategy A: document.execCommand('insertText')
   * Preserves browser undo stack and advances caret past trailing punctuation.
   * @private
   */
  _replaceViaExecCommand(wordRange, replacement, trailingPunct = "") {
    try {
      const sel = globalThis.getSelection();
      sel.removeAllRanges();
      sel.addRange(wordRange);

      const success = document.execCommand("insertText", false, replacement);
      if (!success) return false;

      if (trailingPunct && document.createRange && sel.anchorNode && sel.anchorNode.nodeType === 3) {
        const nodeText = sel.anchorNode.nodeValue || "";
        const anchorOff = sel.anchorOffset;
        if (nodeText.slice(anchorOff, anchorOff + trailingPunct.length) === trailingPunct) {
          const nextRange = document.createRange();
          nextRange.setStart(sel.anchorNode, anchorOff + trailingPunct.length);
          nextRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(nextRange);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Attempts replacement using Strategy B: Direct DOM TextNode manipulation
   * Used as fallback if execCommand is blocked or disabled.
   * @private
   */
  _replaceViaDomTextNode(textNode, start, end, replacement, container = null, trailingPunct = "") {
    try {
      const currentVal = textNode.nodeValue || "";
      textNode.nodeValue = currentVal.slice(0, start) + replacement + currentVal.slice(end);
      const caretPos = Math.min(
        textNode.nodeValue.length,
        start + replacement.length + (trailingPunct ? trailingPunct.length : 0)
      );

      if (globalThis.getSelection && document.createRange) {
        const sel = globalThis.getSelection();
        const newRange = document.createRange();
        newRange.setStart(textNode, caretPos);
        newRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(newRange);
      }

      if (container && typeof container.dispatchEvent === "function") {
        try {
          const evt = (typeof InputEvent !== "undefined")
            ? new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertReplacementText", data: replacement })
            : new Event("input", { bubbles: true });
          container.dispatchEvent(evt);
        } catch (_) {}
      }

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Executes word replacement on contenteditable element with graceful fallback.
   *
   * @param {HTMLElement} activeElement
   * @param {string} replacement
   * @param {Object} extractedData
   * @returns {{ success: boolean, strategy: string }}
   */
  replaceWord(activeElement, replacement, extractedData) {
    if (!extractedData || !replacement) {
      return { success: false, strategy: "none" };
    }

    const { range, textNode, startIndex, endIndex, trailingPunct = "" } = extractedData;
    const container = _CETokenUtils
      ? _CETokenUtils.findContentEditableHost(activeElement)
      : activeElement;
    if (container && typeof container.focus === "function") {
      try { container.focus(); } catch (_) {}
    }

    if (range && typeof document !== "undefined" && typeof document.execCommand === "function") {
      const execSuccess = this._replaceViaExecCommand(range, replacement, trailingPunct);
      if (execSuccess) {
        return { success: true, strategy: "execCommand" };
      }
    }

    if (textNode) {
      const domSuccess = this._replaceViaDomTextNode(textNode, startIndex, endIndex, replacement, container, trailingPunct);
      if (domSuccess) {
        return { success: true, strategy: "domTextNode" };
      }
    }

    return { success: false, strategy: "failed" };
  }
}

globalThis.SpaceFix = globalThis.SpaceFix || globalThis.SpellCorrector || {};
globalThis.SpellCorrector = globalThis.SpaceFix;
globalThis.SpaceFix.ContentEditableAdapter = ContentEditableAdapter;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { ContentEditableAdapter };
}
