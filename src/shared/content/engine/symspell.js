/**
 * SpaceFix Phase 2 - Binary SymSpell Engine Module (SPFX v2)
 * High-speed candidate generation backed directly by zero-copy TypedArray views
 * and zero-GC flat matrix Damerau-Levenshtein evaluation.
 */

const _BinIdxSym = globalThis.SpaceFix?.BinaryIndex || (typeof require === "function" ? require("./binary_index.js") : null);

const DL_MAX_LEN = 64;
const _DL_BUF = new Uint16Array(DL_MAX_LEN * DL_MAX_LEN);

class SymSpell {
  /**
   * @param {Object|ArrayBuffer|string[]} [wordsOrView=[]] - SPFX v2 view/ArrayBuffer or mock words array
   * @param {Object<string, number[]>} [deletes={}] - Mock deletes map (used when first arg is words array)
   * @param {Object<string, number>} [wordFreqMap={}] - Optional mock frequency map
   */
  constructor(wordsOrView = [], deletes = {}, wordFreqMap = {}) {
    if (wordsOrView === null) {
      this.view = null;
    } else if (wordsOrView instanceof ArrayBuffer) {
      this.view = _BinIdxSym.parseBinaryIndex(wordsOrView);
    } else if (!Array.isArray(wordsOrView) && wordsOrView.magic === _BinIdxSym.SPFX_MAGIC) {
      this.view = wordsOrView;
    } else {
      this.view = _BinIdxSym.buildBinaryViewFromMocks(wordsOrView, deletes, wordFreqMap);
    }
  }

  /**
   * Calculates Damerau-Levenshtein distance (optimal string alignment)
   * using a zero-allocation flat Uint16Array for tokens < 64 chars (safe fallback otherwise).
   * @param {string} s1
   * @param {string} s2
   * @param {number} [maxDistance=2]
   * @returns {number}
   */
  damerauLevenshtein(s1, s2, maxDistance = 2) {
    const len1 = s1.length;
    const len2 = s2.length;

    if (Math.abs(len1 - len2) > maxDistance) {
      return maxDistance + 1;
    }

    if (len1 === 0) return len2;
    if (len2 === 0) return len1;

    if (len1 < DL_MAX_LEN && len2 < DL_MAX_LEN) {
      const W = len2 + 1;
      for (let i = 0; i <= len1; i++) _DL_BUF[i * W] = i;
      for (let j = 0; j <= len2; j++) _DL_BUF[j] = j;

      for (let i = 1; i <= len1; i++) {
        const c1 = s1.charCodeAt(i - 1);
        const rowOff = i * W;
        const prevRowOff = (i - 1) * W;

        for (let j = 1; j <= len2; j++) {
          const c2 = s2.charCodeAt(j - 1);
          const cost = c1 === c2 ? 0 : 1;

          let best = _DL_BUF[prevRowOff + j - 1] + cost; // substitution / match
          const del = _DL_BUF[prevRowOff + j] + 1;       // deletion
          if (del < best) best = del;
          const ins = _DL_BUF[rowOff + j - 1] + 1;       // insertion
          if (ins < best) best = ins;

          if (i > 1 && j > 1 && c1 === s2.charCodeAt(j - 2) && s1.charCodeAt(i - 2) === c2) {
            const tr = _DL_BUF[(i - 2) * W + (j - 2)] + cost;
            if (tr < best) best = tr;
          }
          _DL_BUF[rowOff + j] = best;
        }
      }
      return _DL_BUF[len1 * W + len2];
    }

    // Dynamic fallback for oversized tokens (>= 64 chars)
    const d = [];
    for (let i = 0; i <= len1; i++) {
      d[i] = new Array(len2 + 1).fill(0);
      d[i][0] = i;
    }
    for (let j = 0; j <= len2; j++) {
      d[0][j] = j;
    }

    for (let i = 1; i <= len1; i++) {
      for (let j = 1; j <= len2; j++) {
        const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
        d[i][j] = Math.min(
          d[i - 1][j] + 1,
          d[i][j - 1] + 1,
          d[i - 1][j - 1] + cost
        );

        if (i > 1 && j > 1 && s1[i - 1] === s2[j - 2] && s1[i - 2] === s2[j - 1]) {
          d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + cost);
        }
      }
    }
    return d[len1][len2];
  }

  /**
   * Generates candidate corrections for a typo using length-dependent edit distance.
   * Rules:
   *   Length <= 3: max edit distance = 1
   *   Length >= 4: max edit distance = 2
   *
   * @param {string} typo
   * @returns {Array<{ word: string, distance: number, frequency: number, wordId: number }>}
   */
  lookup(typo) {
    if (!typo || !this.view || this.view.wordCount === 0) return [];
    const view = this.view;
    const input = typo.toLowerCase();

    // 1. Exact match check (zero JS string allocation)
    const exactId = _BinIdxSym.lookupWordId(view, input);
    if (exactId !== -1) {
      return [{
        word: input,
        distance: 0,
        frequency: view.wordFreqs[exactId] || 1,
        wordId: exactId
      }];
    }

    // Length <= 3 -> max distance 1; Length >= 4 -> max distance 2
    const maxDistance = input.length <= 3 ? 1 : 2;
    const checkedIds = new Set();
    const candidatesMap = new Map(); // wordId -> { word, distance }

    const checkCandidate = (wordId) => {
      if (wordId >= view.wordCount || checkedIds.has(wordId)) return;
      checkedIds.add(wordId);

      const candidateWord = _BinIdxSym.decodeWord(view, wordId);
      if (!candidateWord) return;

      if (Math.abs(candidateWord.length - input.length) > maxDistance) {
        return;
      }

      const exactDistance = this.damerauLevenshtein(input, candidateWord, maxDistance);
      if (exactDistance <= maxDistance) {
        candidatesMap.set(wordId, { word: candidateWord, distance: exactDistance });
      }
    };

    // 2. Direct match with dictionary deletions (omissions from valid words)
    _BinIdxSym.forEachDeleteCandidate(view, input, checkCandidate);

    // 3. 1-letter deletions of the typo
    const d1Set = new Set();
    for (let i = 0; i < input.length; i++) {
      const d1 = input.slice(0, i) + input.slice(i + 1);
      if (!d1) continue;
      d1Set.add(d1);

      const d1WordId = _BinIdxSym.lookupWordId(view, d1);
      if (d1WordId !== -1) {
        checkCandidate(d1WordId);
      }

      _BinIdxSym.forEachDeleteCandidate(view, d1, checkCandidate);
    }

    // 4. 2-letter deletions of the typo (only if length >= 4)
    if (maxDistance >= 2) {
      for (const d1 of d1Set) {
        if (d1.length <= 1) continue;
        for (let i = 0; i < d1.length; i++) {
          const d2 = d1.slice(0, i) + d1.slice(i + 1);
          if (!d2) continue;

          const d2WordId = _BinIdxSym.lookupWordId(view, d2);
          if (d2WordId !== -1) {
            checkCandidate(d2WordId);
          }

          _BinIdxSym.forEachDeleteCandidate(view, d2, checkCandidate);
        }
      }
    }

    // 5. Build candidate objects reading exact frequency by wordId
    const results = [];
    for (const [wordId, info] of candidatesMap.entries()) {
      const storedFreq = view.wordFreqs[wordId];
      results.push({
        word: info.word,
        distance: info.distance,
        frequency: storedFreq > 0 ? storedFreq : (view.wordCount - wordId),
        wordId
      });
    }

    return results;
  }
}

globalThis.SpaceFix = globalThis.SpaceFix || globalThis.SpellCorrector || {};
globalThis.SpellCorrector = globalThis.SpaceFix;
globalThis.SpaceFix.SymSpell = SymSpell;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { SymSpell };
}
