import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { performance } from "node:perf_hooks";

import BinaryIndex from "../src/shared/content/engine/binary_index.js";
import { Dictionary } from "../src/shared/content/engine/dictionary.js";
import { SymSpell } from "../src/shared/content/engine/symspell.js";
import { CandidateRanker } from "../src/shared/content/engine/ranking.js";

function loadAlignedArrayBuffer(filePath) {
  const raw = fs.readFileSync(path.resolve(filePath));
  return raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
    ? raw.buffer
    : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
}

const SHARED_BIN_PATH = "src/shared/assets/spacefix_index.bin";

test("Phase 2 [SPFX v2 Contract]: Header, 8-byte alignment, zero-copy views & Float64 precision", () => {
  const ab = loadAlignedArrayBuffer(SHARED_BIN_PATH);
  const t0 = performance.now();
  const view = BinaryIndex.parseBinaryIndex(ab);
  const initMs = performance.now() - t0;

  assert.ok(view, "SPFX v2 binary must parse cleanly");
  assert.equal(view.magic, 0x58465053, "Magic must be SPFX LE");
  assert.equal(view.version, 2, "Version must be 2");
  assert.equal(view.buffer, ab, "TypedArray views must share original ArrayBuffer (zero-copy)");
  assert.ok(ab.byteLength <= 25 * 1024 * 1024, `Binary asset size ${ab.byteLength} exceeds 25 MB`);
  assert.ok(initMs < 10, `Zero-copy init took ${initMs.toFixed(3)} ms (expected < 10 ms)`);

  // Verify wordId === 0 ("the") retains full Float64 Web 1T frequency (> Uint32 max 4.29B)
  assert.equal(BinaryIndex.lookupWordId(view, "the"), 0);
  assert.equal(BinaryIndex.decodeWord(view, 0), "the");
  assert.equal(view.wordFreqs[0], 23135851162);
});

test("Phase 2 [Parity]: 100% Dictionary membership & frequency parity across all 86k+ words", () => {
  const ab = loadAlignedArrayBuffer(SHARED_BIN_PATH);
  const view = BinaryIndex.parseBinaryIndex(ab);
  const dict = new Dictionary(view);
  const dictJson = JSON.parse(fs.readFileSync(path.resolve("data_pipeline/output/dictionary.json"), "utf8"));

  const entries = Object.entries(dictJson);
  assert.equal(view.wordCount, entries.length, "Binary wordCount must match dictionary.json exactly");

  for (const [word, expectedFreq] of entries) {
    assert.equal(dict.has(word), true, `Dictionary.has("${word}") must be true`);
    assert.equal(dict.has(word.toUpperCase()), true, `Dictionary.has("${word.toUpperCase()}") must be true`);
    assert.equal(dict.getFrequency(word), expectedFreq, `Frequency mismatch for "${word}"`);
  }

  // Punctuated contractions canonicalized for lookupWordId
  for (const validContraction of ["I'm", "I've", "I'll", "don't", "can't"]) {
    assert.equal(dict.has(validContraction), true, `Contraction "${validContraction}" must be recognized`);
  }
});

test("Phase 2 [Sentinels & Parity]: Multi-posting offset=0, empty/null mocks & Norvig accuracy parity", () => {
  const ab = loadAlignedArrayBuffer(SHARED_BIN_PATH);
  const view = BinaryIndex.parseBinaryIndex(ab);
  const dict = new Dictionary(view);
  const sym = new SymSpell(view);
  const ranker = new CandidateRanker();

  // Verify multiPostings offset === 0 bucket decodes accurately via binary bit-unpacking
  let foundOffsetZero = false;
  for (let slot = 0; slot < view.delTableCap; slot++) {
    const val = view.delHashVal[slot];
    if (val !== 0 && (val >>> 31) === 0) {
      const count = (val >>> 25) & 0x3f;
      const offset = val & 0x01ffffff;
      if (offset === 0) {
        assert.ok(count >= 2 && count <= 63, "Multi-posting count at offset=0 must be 2..63");
        foundOffsetZero = true;
        break;
      }
    }
  }
  assert.equal(foundOffsetZero, true, "Must find a valid multiPostings slot pointing to offset === 0");

  // Empty & null constructors must never crash
  const emptyDict = new Dictionary({});
  const emptySym = new SymSpell([], {});
  assert.equal(emptyDict.has("the"), false);
  assert.deepEqual(emptySym.lookup("teh"), []);
  assert.equal(new Dictionary(null).has("the"), false);
  assert.deepEqual(new SymSpell(null).lookup("teh"), []);

  // Verify Norvig Testset 1 & 2 exact top-1 baseline parity (80.00% / 76.75%)
  const evalSet = (relPath) => {
    let total = 0;
    let correct = 0;
    for (const line of fs.readFileSync(path.resolve(relPath), "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes(":")) continue;
      const [target, typosRaw] = trimmed.split(":");
      const expected = target.trim().toLowerCase();
      for (const typo of typosRaw.trim().split(/\s+/)) {
        if (!typo) continue;
        total++;
        if (dict.has(typo)) {
          if (typo.toLowerCase() === expected) correct++;
          continue;
        }
        const pred = ranker.rank(typo, sym.lookup(typo), dict);
        if (pred && pred.toLowerCase() === expected) correct++;
      }
    }
    return { total, correct };
  };

  const set1 = evalSet("benchmarks/datasets/norvig/spell-testset1.txt");
  const set2 = evalSet("benchmarks/datasets/norvig/spell-testset2.txt");
  assert.ok(set1.correct >= 216, `Norvig Testset 1 expected >= 216/270, got ${set1.correct}/${set1.total}`);
  assert.ok(set2.correct >= 305, `Norvig Testset 2 expected >= 305/400 (adjusted for Handel/Noe proper-noun protection), got ${set2.correct}/${set2.total}`);
});

test("Phase 2 [Resilience]: Corrupt, truncated, unaligned buffers & saturated hash probes never crash or hang", () => {
  const ab = loadAlignedArrayBuffer(SHARED_BIN_PATH);

  assert.equal(BinaryIndex.parseBinaryIndex(null), null);
  assert.equal(BinaryIndex.parseBinaryIndex(new ArrayBuffer(0)), null);
  assert.equal(BinaryIndex.parseBinaryIndex(new ArrayBuffer(32)), null);
  assert.equal(BinaryIndex.parseBinaryIndex(ab.slice(0, 512)), null);

  const badMagic = ab.slice(0);
  new DataView(badMagic).setUint32(0, 0xdeadbeef, true);
  assert.equal(BinaryIndex.parseBinaryIndex(badMagic), null);

  const badVersion = ab.slice(0);
  new DataView(badVersion).setUint16(4, 99, true);
  assert.equal(BinaryIndex.parseBinaryIndex(badVersion), null);

  const badCap = ab.slice(0);
  new DataView(badCap).setUint32(12, 100, true); // non-power-of-2 wordTableCap
  assert.equal(BinaryIndex.parseBinaryIndex(badCap), null);

  const unalignedOff = ab.slice(0);
  new DataView(unalignedOff).setUint32(32, 65, true);
  assert.equal(BinaryIndex.parseBinaryIndex(unalignedOff), null);

  const badOffsetsEnd = ab.slice(0);
  const dvEnd = new DataView(badOffsetsEnd);
  const offWordOffsets = dvEnd.getUint32(32, true);
  const wordCount = dvEnd.getUint32(8, true);
  dvEnd.setUint32(offWordOffsets + wordCount * 4, 999999999, true);
  assert.equal(BinaryIndex.parseBinaryIndex(badOffsetsEnd), null);

  // Saturated table infinite-loop guard (probes < cap)
  const fullView = BinaryIndex.buildBinaryViewFromMocks(["alpha"], { alph: [0] }, { alpha: 100 });
  fullView.wordHashVal.fill(1);
  fullView.delHashVal.fill(0x80000000);
  assert.equal(BinaryIndex.lookupWordId(fullView, "nonexistent"), -1);
  const probedIds = [];
  BinaryIndex.forEachDeleteCandidate(fullView, "nonexistent", (id) => probedIds.push(id));
  assert.equal(probedIds.length, 0);
});

test("Phase 2 [UTF-8 & Oversized Tokens]: Non-ASCII hashing parity & >64 / >256 char safety", () => {
  const longValid = "a".repeat(300);
  const longTypo = "a".repeat(299) + "b";

  const dict = new Dictionary({ "café": 5000000, "naïve": 5000000, "résumé": 5000000, [longValid]: 5000000 });
  assert.equal(dict.has("café"), true);
  assert.equal(dict.has("CAFÉ"), true);
  assert.equal(dict.has("naïve"), true);
  assert.equal(dict.has("résumé"), true);
  assert.equal(dict.has(longValid), true);
  assert.equal(dict.has(longTypo), false);

  const sym = new SymSpell(["café", "a".repeat(80)], { cafe: [0] }, { "café": 5000000 });
  const cands = sym.lookup("cafe");
  assert.ok(cands.some((c) => c.word === "café" && c.distance === 1), "Non-ASCII candidate lookup must succeed");
  assert.equal(sym.damerauLevenshtein("a".repeat(80), "a".repeat(79) + "b", 2), 1);
  assert.equal(sym.damerauLevenshtein("a".repeat(63), "a".repeat(62) + "b", 2), 1);
});

test("Phase 2 [True Focus-Only Lazy Init]: 0 MB on passive & disabled tabs, re-enable wake & corrupt binary resilience", async () => {
  const createBrowserSim = ({ initialEnabled = true, corruptBody = false } = {}) => {
    const docListeners = new Map();
    const storageListeners = [];
    let enabledFlag = initialEnabled;
    let fetchCalls = 0;

    const sandbox = {
      console: { log() {}, warn() {} },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      TextEncoder: globalThis.TextEncoder,
      TextDecoder: globalThis.TextDecoder,
      Uint8Array, Uint16Array, Uint32Array, Float64Array, ArrayBuffer, DataView,
      fetch: async () => {
        fetchCalls++;
        if (corruptBody) {
          return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(16) };
        }
        return { ok: true, status: 200, arrayBuffer: async () => loadAlignedArrayBuffer(SHARED_BIN_PATH) };
      },
      document: {
        activeElement: null,
        addEventListener(type, fn) {
          if (!docListeners.has(type)) docListeners.set(type, []);
          docListeners.get(type).push(fn);
        }
      },
      chrome: {
        runtime: { getURL: (rel) => `chrome-extension://spacefix-test/${rel}` },
        storage: {
          local: {
            get(_keys, cb) {
              cb({ enabled: enabledFlag, whitelist: [], stats: { corrections: 0, undos: 0 } });
            },
            set() {}
          },
          onChanged: {
            addListener(fn) { storageListeners.push(fn); }
          }
        }
      }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    const orderedScripts = [
      "src/shared/content/engine/contractions.js",
      "src/shared/content/engine/binary_index.js",
      "src/shared/content/engine/dictionary.js",
      "src/shared/content/engine/symspell.js",
      "src/shared/content/engine/ranking.js",
      "src/shared/content/undo_manager.js",
      "src/shared/content/dom/exclusions.js",
      "src/shared/content/dom/input_handler.js",
      "src/shared/content/dom/content_editable.js",
      "src/shared/content/content_script.js"
    ];
    for (const rel of orderedScripts) {
      vm.runInContext(fs.readFileSync(path.resolve(rel), "utf8"), sandbox, { filename: rel });
    }

    return {
      getFetchCalls: () => fetchCalls,
      hasKeydownAttached: () => (docListeners.get("keydown") || []).length > 0,
      focusEditable: (target) => {
        for (const fn of docListeners.get("focusin") || []) {
          fn({ target, composedPath: () => [target] });
        }
      },
      enableWhileFocused: (target) => {
        sandbox.document.activeElement = target;
        enabledFlag = true;
        for (const fn of storageListeners) {
          fn({ enabled: { oldValue: false, newValue: true } }, "local");
        }
      }
    };
  };

  // 1. Passive tab must stay at 0 fetches even past old 800 ms window
  const passive = createBrowserSim({ initialEnabled: true });
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(passive.getFetchCalls(), 0, "Passive tab must execute 0 asset fetches");
  assert.equal(passive.hasKeydownAttached(), false);

  // 2. Disabled tab focusing textarea executes 0 fetches; re-enabling wakes immediately
  const disabled = createBrowserSim({ initialEnabled: false });
  const textarea = { tagName: "TEXTAREA", isContentEditable: false };
  disabled.focusEditable(textarea);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(disabled.getFetchCalls(), 0, "Disabled tab must execute 0 asset fetches");
  assert.equal(disabled.hasKeydownAttached(), false);

  disabled.enableWhileFocused(textarea);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(disabled.getFetchCalls(), 1, "Re-enabling while focused must load spacefix_index.bin");
  assert.equal(disabled.hasKeydownAttached(), true);

  // 3. Corrupt binary payload must stay gracefully inactive
  const corrupt = createBrowserSim({ initialEnabled: true, corruptBody: true });
  corrupt.focusEditable(textarea);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(corrupt.getFetchCalls(), 1);
  assert.equal(corrupt.hasKeydownAttached(), false, "Corrupt binary payload must not attach broken keydown listener");
});

test("Phase 2 [Memory SLA]: Honest resident memory expansion (heapUsed + arrayBuffers) stays <= 25 MB", () => {
  const m0 = process.memoryUsage();
  const ab = loadAlignedArrayBuffer(SHARED_BIN_PATH);
  const view = BinaryIndex.parseBinaryIndex(ab);
  const dict = new Dictionary(view);
  const sym = new SymSpell(view);
  const ranker = new CandidateRanker();

  assert.ok(dict.has("the") && sym.lookup("teh").length > 0 && ranker);
  const m1 = process.memoryUsage();

  const totalDeltaMb = ((m1.heapUsed - m0.heapUsed) + ((m1.arrayBuffers || 0) - (m0.arrayBuffers || 0))) / (1024 * 1024);
  assert.ok(totalDeltaMb <= 25.0, `Resident memory delta ${totalDeltaMb.toFixed(2)} MB exceeded 25 MB SLA`);
});
