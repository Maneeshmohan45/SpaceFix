/**
 * SpaceFix Phase 2 - Unified Binary Index Module (SPFX v2)
 *
 * Provides zero-copy TypedArray parsing, deterministic dual-32-bit UTF-8 hashing
 * matching data_pipeline/scripts/build_symspell_index.py bit-for-bit, raw-byte
 * word probing, 6-bit count unsigned bit unpacking, and mock-to-binary adapter
 * support so production and unit tests share one exact lookup codepath.
 */

const SPFX_MAGIC = 0x58465053; // "SPFX" little-endian
const SPFX_VERSION = 2;
const HEADER_SIZE = 64;
const MAX_POSTINGS_PER_DELETE = 63;

const imul = Math.imul;
const _SCRATCH_BYTES = new Uint8Array(256);
const _HASH_PAIR = new Uint32Array(2);
const _TEXT_ENCODER = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const _TEXT_DECODER = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

function align8(value) {
  return (value + 7) & ~7;
}

/**
 * Encodes a string to UTF-8 bytes without allocating on the common ASCII fast path.
 * Returned `bytes` view is only valid until the next call to `encodeUtf8View`.
 */
function encodeUtf8View(str) {
  const len = str.length;
  if (len <= _SCRATCH_BYTES.length) {
    let ascii = true;
    for (let i = 0; i < len; i++) {
      const code = str.charCodeAt(i);
      if (code >= 128) {
        ascii = false;
        break;
      }
      _SCRATCH_BYTES[i] = code;
    }
    if (ascii) {
      return { bytes: _SCRATCH_BYTES, len };
    }
  }
  const encoded = _TEXT_ENCODER ? _TEXT_ENCODER.encode(str) : Uint8Array.from(Buffer.from(str, "utf-8"));
  return { bytes: encoded, len: encoded.length };
}

/**
 * Deterministic dual-32-bit hash over UTF-8 bytes matching Python `hash_utf8_dual`.
 * Writes [h1, h2] into shared `_HASH_PAIR` to guarantee zero heap allocation per lookup.
 */
function hashUtf8Dual(bytes, len, seed) {
  let h1 = (0x811c9dc5 ^ seed) >>> 0;
  let h2 = (0x9e3779b9 ^ imul(seed, 0x85ebca6b)) >>> 0;

  for (let i = 0; i < len; i++) {
    const b = bytes[i];
    h1 = imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = imul(h2 ^ b, 0x1b873593) >>> 0;
    h2 = ((h2 << 15) | (h2 >>> 17)) >>> 0;
  }

  h1 ^= h1 >>> 16;
  h1 = imul(h1, 0x85ebca6b) >>> 0;
  h1 ^= h1 >>> 13;
  h1 = imul(h1, 0xc2b2ae35) >>> 0;
  h1 ^= h1 >>> 16;

  h2 ^= h2 >>> 15;
  h2 = imul(h2, 0x2c1b3c6d) >>> 0;
  h2 ^= h2 >>> 12;
  h2 = imul(h2, 0x297a2d39) >>> 0;
  h2 ^= h2 >>> 15;

  _HASH_PAIR[0] = h1 >>> 0;
  _HASH_PAIR[1] = h2 >>> 0;
}

/**
 * Parses and strictly validates an SPFX v2 ArrayBuffer using zero-copy TypedArray views.
 * Returns null cleanly on malformed, corrupt, or truncated buffers without throwing.
 * @param {ArrayBuffer} buf
 * @returns {Object|null}
 */
function parseBinaryIndex(buf) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < HEADER_SIZE) {
    if (typeof console !== "undefined") console.warn("SpaceFix: invalid or truncated binary buffer");
    return null;
  }

  const totalBytes = buf.byteLength;
  const dv = new DataView(buf, 0, HEADER_SIZE);
  const magic = dv.getUint32(0, true);
  const version = dv.getUint16(4, true);

  if (magic !== SPFX_MAGIC || version !== SPFX_VERSION) {
    if (typeof console !== "undefined") console.warn(`SpaceFix: invalid SPFX header magic/version (${magic.toString(16)} v${version})`);
    return null;
  }

  const wordCount = dv.getUint32(8, true);
  const wordTableCap = dv.getUint32(12, true);
  const delTableCap = dv.getUint32(16, true);
  const multiPostingsLen = dv.getUint32(20, true);
  const wordsUtf8Len = dv.getUint32(24, true);
  const hashSeed = dv.getUint32(28, true);

  const offWordOffsets = dv.getUint32(32, true);
  const offWordFreqs = dv.getUint32(36, true);
  const offWordsUtf8 = dv.getUint32(40, true);
  const offWordHashTag = dv.getUint32(44, true);
  const offWordHashVal = dv.getUint32(48, true);
  const offDelHashTag = dv.getUint32(52, true);
  const offDelHashVal = dv.getUint32(56, true);
  const offMultiPostings = dv.getUint32(60, true);

  if (!isPowerOfTwo(wordTableCap) || !isPowerOfTwo(delTableCap)) {
    if (typeof console !== "undefined") console.warn("SpaceFix: non-power-of-two hash table capacity");
    return null;
  }

  const sections = [
    [offWordOffsets, (wordCount + 1) * 4],
    [offWordFreqs, wordCount * 8],
    [offWordsUtf8, wordsUtf8Len],
    [offWordHashTag, wordTableCap * 4],
    [offWordHashVal, wordTableCap * 4],
    [offDelHashTag, delTableCap * 4],
    [offDelHashVal, delTableCap * 4],
    [offMultiPostings, multiPostingsLen * 4]
  ];

  for (let i = 0; i < sections.length; i++) {
    const off = sections[i][0];
    const size = sections[i][1];
    if ((off & 7) !== 0 || off < HEADER_SIZE || size < 0 || off > totalBytes || size > totalBytes - off) {
      if (typeof console !== "undefined") console.warn(`SpaceFix: corrupt or unaligned SPFX section offset at index ${i}`);
      return null;
    }
  }

  const wordOffsets = new Uint32Array(buf, offWordOffsets, wordCount + 1);
  if (wordOffsets[wordCount] > wordsUtf8Len) {
    if (typeof console !== "undefined") console.warn("SpaceFix: wordOffsets end exceeds wordsUtf8Len");
    return null;
  }

  return {
    magic: SPFX_MAGIC,
    version: SPFX_VERSION,
    buffer: buf,
    wordCount,
    wordTableCap,
    delTableCap,
    multiPostingsLen,
    wordsUtf8Len,
    hashSeed,
    wordOffsets,
    wordFreqs: new Float64Array(buf, offWordFreqs, wordCount),
    wordsUtf8: new Uint8Array(buf, offWordsUtf8, wordsUtf8Len),
    wordHashTag: new Uint32Array(buf, offWordHashTag, wordTableCap),
    wordHashVal: new Uint32Array(buf, offWordHashVal, wordTableCap),
    delHashTag: new Uint32Array(buf, offDelHashTag, delTableCap),
    delHashVal: new Uint32Array(buf, offDelHashVal, delTableCap),
    multiPostings: new Uint32Array(buf, offMultiPostings, multiPostingsLen)
  };
}

/**
 * Decodes UTF-8 bytes of a single matched wordId to a JS string (only used for actual candidates).
 */
function decodeWord(view, wordId) {
  if (!view || wordId < 0 || wordId >= view.wordCount) return "";
  const start = view.wordOffsets[wordId];
  const end = view.wordOffsets[wordId + 1];
  if (end <= start || end > view.wordsUtf8Len) return "";

  const wordsUtf8 = view.wordsUtf8;
  const len = end - start;
  let ascii = true;
  for (let i = start; i < end; i++) {
    if (wordsUtf8[i] >= 128) {
      ascii = false;
      break;
    }
  }

  if (ascii) {
    if (len <= 32) {
      let out = "";
      for (let i = start; i < end; i++) {
        out += String.fromCharCode(wordsUtf8[i]);
      }
      return out;
    }
    return String.fromCharCode.apply(null, wordsUtf8.subarray(start, end));
  }

  if (_TEXT_DECODER) {
    return _TEXT_DECODER.decode(wordsUtf8.subarray(start, end));
  }
  return Buffer.from(wordsUtf8.subarray(start, end)).toString("utf-8");
}

function bytesEqualSlice(bytes, len, targetBuf, start, end) {
  if (end - start !== len || end > targetBuf.length) return false;
  for (let i = 0; i < len; i++) {
    if (bytes[i] !== targetBuf[start + i]) return false;
  }
  return true;
}

/**
 * Looks up a lowercase word's wordId using raw UTF-8 byte probing (zero JS string allocation).
 * Returns -1 if not found.
 */
function lookupWordId(view, lowerWord) {
  if (!view || !lowerWord || view.wordCount === 0) return -1;
  const { bytes, len } = encodeUtf8View(lowerWord);
  hashUtf8Dual(bytes, len, view.hashSeed);
  const h1 = _HASH_PAIR[0];
  const h2 = _HASH_PAIR[1];

  const cap = view.wordTableCap;
  const mask = cap - 1;
  let slot = h1 & mask;

  for (let probes = 0; probes < cap; probes++) {
    const val = view.wordHashVal[slot];
    if (val === 0) return -1;
    if (view.wordHashTag[slot] === h2) {
      const wid = val - 1;
      if (wid < view.wordCount) {
        const start = view.wordOffsets[wid];
        const end = view.wordOffsets[wid + 1];
        if (bytesEqualSlice(bytes, len, view.wordsUtf8, start, end)) {
          return wid;
        }
      }
    }
    slot = (slot + 1) & mask;
  }
  return -1;
}

/**
 * Looks up a deletion key and invokes `callback(wordId)` for every mapped candidate.
 * Uses strict unsigned shifts (`>>>`) and bounded probing.
 */
function forEachDeleteCandidate(view, lowerDelKey, callback) {
  if (!view || !lowerDelKey || view.wordCount === 0) return;
  const { bytes, len } = encodeUtf8View(lowerDelKey);
  hashUtf8Dual(bytes, len, view.hashSeed);
  const h1 = _HASH_PAIR[0];
  const h2 = _HASH_PAIR[1];

  const cap = view.delTableCap;
  const mask = cap - 1;
  let slot = h1 & mask;

  for (let probes = 0; probes < cap; probes++) {
    const val = view.delHashVal[slot];
    if (val === 0) return;
    if (view.delHashTag[slot] === h2) {
      if ((val >>> 31) === 1) {
        callback(val & 0x7fffffff);
      } else {
        const count = (val >>> 25) & 0x3f;
        const offset = val & 0x01ffffff;
        const multi = view.multiPostings;
        if (offset + count <= multi.length) {
          for (let k = 0; k < count; k++) {
            callback(multi[offset + k]);
          }
        }
      }
      return;
    }
    slot = (slot + 1) & mask;
  }
}

function nextPow2(count) {
  let cap = 16;
  while (count > Math.floor(cap * 0.72)) {
    cap <<= 1;
  }
  return cap;
}

/**
 * Builds an in-memory SPFX v2 BinaryIndex view from small JS mock objects for unit tests
 * so Dictionary and SymSpell share one single lookup implementation across prod and tests.
 * Preserves input word indices when `words` is passed as an array.
 */
function buildBinaryViewFromMocks(wordsOrFreqMap = [], deletes = {}, wordFreqMap = {}) {
  let wordsList;
  let freqLookup;

  if (Array.isArray(wordsOrFreqMap)) {
    wordsList = wordsOrFreqMap;
    freqLookup = wordFreqMap || {};
  } else {
    freqLookup = wordsOrFreqMap || {};
    wordsList = Object.keys(freqLookup);
  }

  const wordCount = wordsList.length;
  const wordTableCap = nextPow2(wordCount);
  const delKeys = Object.keys(deletes || {});
  const delTableCap = nextPow2(delKeys.length);

  const encodedWords = wordsList.map((w) => {
    const lower = String(w).toLowerCase();
    return _TEXT_ENCODER ? _TEXT_ENCODER.encode(lower) : Uint8Array.from(Buffer.from(lower, "utf-8"));
  });

  let wordsUtf8Len = 0;
  for (let i = 0; i < encodedWords.length; i++) wordsUtf8Len += encodedWords[i].length;

  const delEntries = [];
  const multiPostings = [];
  for (let i = 0; i < delKeys.length; i++) {
    const key = delKeys[i].toLowerCase();
    const ids = deletes[delKeys[i]];
    if (!ids || ids.length === 0) continue;
    const count = Math.min(ids.length, MAX_POSTINGS_PER_DELETE);
    const keyBytes = _TEXT_ENCODER ? _TEXT_ENCODER.encode(key) : Uint8Array.from(Buffer.from(key, "utf-8"));
    let packedVal;
    if (count === 1) {
      packedVal = (0x80000000 | (ids[0] & 0x7fffffff)) >>> 0;
    } else {
      const offset = multiPostings.length;
      packedVal = ((count << 25) | (offset & 0x01ffffff)) >>> 0;
      for (let k = 0; k < count; k++) multiPostings.push(ids[k]);
    }
    delEntries.push({ bytes: keyBytes, packedVal });
  }

  const multiPostingsLen = multiPostings.length;

  // Find zero-collision hashSeed for delEntries
  let chosenSeed = 0;
  let delHashTag = null;
  let delHashVal = null;
  const delMask = delTableCap - 1;

  for (let seed = 0; seed < 256; seed++) {
    delHashTag = new Uint32Array(delTableCap);
    delHashVal = new Uint32Array(delTableCap);
    let collided = false;
    for (let i = 0; i < delEntries.length; i++) {
      const entry = delEntries[i];
      hashUtf8Dual(entry.bytes, entry.bytes.length, seed);
      const h1 = _HASH_PAIR[0];
      const h2 = _HASH_PAIR[1];
      let slot = h1 & delMask;
      while (delHashVal[slot] !== 0) {
        if (delHashTag[slot] === h2) {
          collided = true;
          break;
        }
        slot = (slot + 1) & delMask;
      }
      if (collided) break;
      delHashTag[slot] = h2;
      delHashVal[slot] = entry.packedVal;
    }
    if (!collided) {
      chosenSeed = seed;
      break;
    }
  }

  const wordHashTag = new Uint32Array(wordTableCap);
  const wordHashVal = new Uint32Array(wordTableCap);
  const wordMask = wordTableCap - 1;
  for (let wid = 0; wid < wordCount; wid++) {
    const bytes = encodedWords[wid];
    hashUtf8Dual(bytes, bytes.length, chosenSeed);
    const h1 = _HASH_PAIR[0];
    const h2 = _HASH_PAIR[1];
    let slot = h1 & wordMask;
    while (wordHashVal[slot] !== 0) {
      slot = (slot + 1) & wordMask;
    }
    wordHashTag[slot] = h2;
    wordHashVal[slot] = wid + 1;
  }

  const offWordOffsets = align8(HEADER_SIZE);
  const offWordFreqs = align8(offWordOffsets + (wordCount + 1) * 4);
  const offWordsUtf8 = align8(offWordFreqs + wordCount * 8);
  const offWordHashTag = align8(offWordsUtf8 + wordsUtf8Len);
  const offWordHashVal = align8(offWordHashTag + wordTableCap * 4);
  const offDelHashTag = align8(offWordHashVal + wordTableCap * 4);
  const offDelHashVal = align8(offDelHashTag + delTableCap * 4);
  const offMultiPostings = align8(offDelHashVal + delTableCap * 4);
  const totalSize = align8(offMultiPostings + multiPostingsLen * 4);

  const buf = new ArrayBuffer(totalSize);
  const dv = new DataView(buf, 0, HEADER_SIZE);
  dv.setUint32(0, SPFX_MAGIC, true);
  dv.setUint16(4, SPFX_VERSION, true);
  dv.setUint16(6, 0, true);
  dv.setUint32(8, wordCount, true);
  dv.setUint32(12, wordTableCap, true);
  dv.setUint32(16, delTableCap, true);
  dv.setUint32(20, multiPostingsLen, true);
  dv.setUint32(24, wordsUtf8Len, true);
  dv.setUint32(28, chosenSeed, true);
  dv.setUint32(32, offWordOffsets, true);
  dv.setUint32(36, offWordFreqs, true);
  dv.setUint32(40, offWordsUtf8, true);
  dv.setUint32(44, offWordHashTag, true);
  dv.setUint32(48, offWordHashVal, true);
  dv.setUint32(52, offDelHashTag, true);
  dv.setUint32(56, offDelHashVal, true);
  dv.setUint32(60, offMultiPostings, true);

  const wordOffsetsView = new Uint32Array(buf, offWordOffsets, wordCount + 1);
  const wordFreqsView = new Float64Array(buf, offWordFreqs, wordCount);
  const wordsUtf8View = new Uint8Array(buf, offWordsUtf8, wordsUtf8Len);

  let cursor = 0;
  for (let wid = 0; wid < wordCount; wid++) {
    const w = wordsList[wid];
    const bytes = encodedWords[wid];
    wordOffsetsView[wid] = cursor;
    wordsUtf8View.set(bytes, cursor);
    cursor += bytes.length;
    wordFreqsView[wid] = Number(freqLookup[w] ?? freqLookup[String(w).toLowerCase()] ?? 0);
  }
  wordOffsetsView[wordCount] = cursor;

  new Uint32Array(buf, offWordHashTag, wordTableCap).set(wordHashTag);
  new Uint32Array(buf, offWordHashVal, wordTableCap).set(wordHashVal);
  new Uint32Array(buf, offDelHashTag, delTableCap).set(delHashTag);
  new Uint32Array(buf, offDelHashVal, delTableCap).set(delHashVal);
  if (multiPostingsLen > 0) {
    new Uint32Array(buf, offMultiPostings, multiPostingsLen).set(multiPostings);
  }

  return parseBinaryIndex(buf);
}

const BinaryIndexAPI = {
  SPFX_MAGIC,
  SPFX_VERSION,
  HEADER_SIZE,
  MAX_POSTINGS_PER_DELETE,
  hashUtf8Dual,
  encodeUtf8View,
  parseBinaryIndex,
  decodeWord,
  lookupWordId,
  forEachDeleteCandidate,
  buildBinaryViewFromMocks
};

globalThis.SpaceFix = globalThis.SpaceFix || globalThis.SpellCorrector || {};
globalThis.SpellCorrector = globalThis.SpaceFix;
globalThis.SpaceFix.BinaryIndex = BinaryIndexAPI;

if (typeof module !== "undefined" && module.exports) {
  module.exports = BinaryIndexAPI;
}
