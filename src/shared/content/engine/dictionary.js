/**
 * SpaceFix Phase 2 - Binary Dictionary Module (SPFX v2)
 * Zero-copy membership validation using raw UTF-8 byte probing, unigram frequencies,
 * and case restoration. Supports mock { word: freq } inputs via BinaryIndex adapter.
 */

const _BinIdxDict = globalThis.SpaceFix?.BinaryIndex || (typeof require === "function" ? require("./binary_index.js") : null);

function _normalizeDictWord(word) {
  if (typeof word !== "string" || !word) return "";
  return (word.indexOf("\u2018") !== -1 || word.indexOf("\u2019") !== -1)
    ? word.replace(/[\u2018\u2019]/g, "'")
    : word;
}

class Dictionary {
  /**
   * @param {Object|ArrayBuffer} [source={}] - SPFX v2 view/ArrayBuffer or mock { word: freq } map
   */
  constructor(source = {}) {
    if (source === null) {
      this.view = null;
    } else if (source instanceof ArrayBuffer) {
      this.view = _BinIdxDict.parseBinaryIndex(source);
    } else if (source.magic === _BinIdxDict.SPFX_MAGIC) {
      this.view = source;
    } else {
      this.view = _BinIdxDict.buildBinaryViewFromMocks(source);
    }
  }

  /**
   * Checks if a word exists in the dictionary (case-insensitive) via raw UTF-8 byte probing.
   * Normalizes typographic curly apostrophes ('\u2018'/'\u2019' -> "'") before probing.
   * Zero JS string allocations on ASCII membership lookups.
   * @param {string} word
   * @returns {boolean}
   */
  has(word) {
    const normalized = _normalizeDictWord(word);
    if (!normalized || !this.view) return false;
    return _BinIdxDict.lookupWordId(this.view, normalized.toLowerCase()) !== -1;
  }

  /**
   * Returns the unigram frequency of a word.
   * @param {string} word
   * @returns {number}
   */
  getFrequency(word) {
    const normalized = _normalizeDictWord(word);
    if (!normalized || !this.view) return 0;
    const wordId = _BinIdxDict.lookupWordId(this.view, normalized.toLowerCase());
    return wordId !== -1 ? this.view.wordFreqs[wordId] : 0;
  }

  /**
   * Restores the original capitalization pattern onto the replacement word.
   * Examples:
   *   "Speling" -> "Spelling" (Capitalized)
   *   "SPELING" -> "SPELLING" (Uppercase)
   *   "speling" -> "spelling" (Lowercase)
   * @param {string} original
   * @param {string} replacement
   * @returns {string}
   */
  restoreCase(original, replacement) {
    if (!original || typeof replacement !== "string" || !replacement) return replacement;

    // 1. All uppercase: "SPELING" -> "SPELLING"
    if (original === original.toUpperCase() && original !== original.toLowerCase()) {
      return replacement.toUpperCase();
    }

    // 2. Capitalized: "Speling" -> "Spelling"
    const firstChar = original.charAt(0);
    if (firstChar === firstChar.toUpperCase() && firstChar !== firstChar.toLowerCase()) {
      return replacement.charAt(0).toUpperCase() + replacement.slice(1).toLowerCase();
    }

    // Fix [CRIT-04]: Pronoun contractions starting with "I'" (e.g. "I'm", "I've", "I'd", "I'll")
    if (replacement.startsWith("I'")) {
      return replacement;
    }

    // 3. Default lowercase
    return replacement.toLowerCase();
  }
}

globalThis.SpaceFix = globalThis.SpaceFix || globalThis.SpellCorrector || {};
globalThis.SpellCorrector = globalThis.SpaceFix;
globalThis.SpaceFix.Dictionary = Dictionary;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { Dictionary };
}
