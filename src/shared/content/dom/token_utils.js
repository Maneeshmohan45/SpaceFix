/**
 * SpaceFix Phase 3B - Shared DOM Token Extraction & ContentEditable Helpers
 * Unifies word boundary extraction, URL/code guards, trailing punctuation,
 * curly apostrophe normalization, Unicode letter protection, and host lookup
 * across <input>/<textarea> and contenteditable surfaces.
 */

const _UNICODE_LETTER_RE = /[\p{L}\p{M}]/u;
const _TRAILING_PUNCT_RE = /[.,!?;:"]/;
const _WORD_CHAR_RE = /[a-zA-Z'\u2018\u2019]/;
const _CODE_DELIM_CHARS = new Set(["_", "-", "/", "\\"]);
const _URL_OR_DOMAIN_RE = /[/@]|www\.|\w+\.\w+|[a-zA-Z0-9]+:\/\//;

function isUnicodeLetter(ch) {
  return Boolean(ch) && _UNICODE_LETTER_RE.test(ch);
}

/**
 * Extracts a clean auto-correctable word span immediately preceding `cursorOffset`,
 * skipping URLs, code identifiers, and non-ASCII/accented tokens without splitting mid-word.
 *
 * @param {string} text
 * @param {number} cursorOffset
 * @returns {{ word: string, startIndex: number, endIndex: number, trailingPunct?: string } | null}
 */
function extractPrecedingTokenSpan(text, cursorOffset) {
  if (typeof text !== "string" || typeof cursorOffset !== "number" || cursorOffset <= 0 || cursorOffset > text.length) {
    return null;
  }

  // Abort if cursor sits inside a word (next character is an ASCII or Unicode letter)
  if (cursorOffset < text.length && isUnicodeLetter(text.charAt(cursorOffset))) {
    return null;
  }

  // Check full whitespace-delimited token for URLs, domains, or emails
  let tokenStart = cursorOffset - 1;
  while (tokenStart >= 0 && !/\s/.test(text.charAt(tokenStart))) {
    tokenStart--;
  }
  tokenStart++;
  const fullToken = text.slice(tokenStart, cursorOffset);
  if (_URL_OR_DOMAIN_RE.test(fullToken)) {
    return null;
  }

  // Strip trailing sentence/clause punctuation between word and cursor
  let end = cursorOffset;
  let trailingPunct = "";
  while (end > 0 && _TRAILING_PUNCT_RE.test(text.charAt(end - 1))) {
    trailingPunct = text.charAt(end - 1) + trailingPunct;
    end--;
  }
  if (end === 0) {
    return null;
  }

  let start = end - 1;
  if (!_WORD_CHAR_RE.test(text.charAt(start))) {
    return null;
  }
  while (start >= 0 && _WORD_CHAR_RE.test(text.charAt(start))) {
    start--;
  }
  start++;

  // Skip code identifiers delimited by _, -, /, \
  if (start > 0) {
    const prevChar = text.charAt(start - 1);
    if (_CODE_DELIM_CHARS.has(prevChar) || isUnicodeLetter(prevChar)) {
      return null;
    }
  }

  // Guard trailing Unicode letter (e.g. accented word followed by punctuation or split span)
  if (end < text.length && isUnicodeLetter(text.charAt(end))) {
    return null;
  }

  let trimmedWord = text.slice(start, end);
  let actualStart = start;
  let actualEnd = end;

  if (trimmedWord.startsWith("'") || trimmedWord.startsWith("\u2018") || trimmedWord.startsWith("\u2019")) {
    trimmedWord = trimmedWord.slice(1);
    actualStart += 1;
  }
  if (trimmedWord.endsWith("'") || trimmedWord.endsWith("\u2018") || trimmedWord.endsWith("\u2019")) {
    trimmedWord = trimmedWord.slice(0, -1);
    actualEnd -= 1;
  }

  if (!trimmedWord || !/[a-zA-Z]/.test(trimmedWord)) {
    return null;
  }

  const result = {
    word: trimmedWord,
    startIndex: actualStart,
    endIndex: actualEnd
  };
  if (trailingPunct) {
    result.trailingPunct = trailingPunct;
  }
  return result;
}

/**
 * Checks whether an element is an editable rich-text surface (`contenteditable`, `""`, `"true"`, `"plaintext-only"`).
 * @param {HTMLElement} element
 * @returns {boolean}
 */
function isContentEditableElement(element) {
  if (!element) return false;
  if (element.nodeType === 3) {
    element = element.parentElement;
    if (!element) return false;
  }
  const attr = typeof element.getAttribute === "function" ? element.getAttribute("contenteditable") : null;
  if (typeof attr === "string") {
    const lower = attr.toLowerCase();
    if (lower === "false") return false;
    if (lower === "" || lower === "true" || lower === "plaintext-only") return true;
  }
  return Boolean(element.isContentEditable);
}

/**
 * Finds the nearest contenteditable host container (supports `""`, `"true"`, `"plaintext-only"`, and Node mocks).
 * @param {HTMLElement|Node} element
 * @returns {HTMLElement|Node|null}
 */
function findContentEditableHost(element) {
  if (!element) return null;
  let current = element.nodeType === 3 ? element.parentElement : element;
  let editableFallback = null;

  while (current) {
    const attr = typeof current.getAttribute === "function" ? current.getAttribute("contenteditable") : null;
    if (typeof attr === "string") {
      const lower = attr.toLowerCase();
      if (lower === "false") break;
      if (lower === "" || lower === "true" || lower === "plaintext-only") {
        return current;
      }
    } else if (current.isContentEditable && !editableFallback) {
      editableFallback = current;
    }
    current = current.parentElement;
  }

  return editableFallback || element;
}

const TokenUtils = {
  isUnicodeLetter,
  extractPrecedingTokenSpan,
  isContentEditableElement,
  findContentEditableHost
};

globalThis.SpaceFix = globalThis.SpaceFix || globalThis.SpellCorrector || {};
globalThis.SpellCorrector = globalThis.SpaceFix;
globalThis.SpaceFix.TokenUtils = TokenUtils;

if (typeof module !== "undefined" && module.exports) {
  module.exports = TokenUtils;
}
