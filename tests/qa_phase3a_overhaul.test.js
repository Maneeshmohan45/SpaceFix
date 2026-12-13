import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import BinaryIndex from "../src/shared/content/engine/binary_index.js";
import { Dictionary } from "../src/shared/content/engine/dictionary.js";
import { SymSpell } from "../src/shared/content/engine/symspell.js";
import { CandidateRanker } from "../src/shared/content/engine/ranking.js";
import { CONTRACTIONS_MAP } from "../src/shared/content/engine/contractions.js";
import { UndoManager } from "../src/shared/content/undo_manager.js";
import { ExclusionsGuard } from "../src/shared/content/dom/exclusions.js";
import { StandardInputHandler } from "../src/shared/content/dom/input_handler.js";
import { ContentScriptOrchestrator } from "../src/shared/content/content_script.js";

const ROOT = process.cwd();

function loadEngine() {
  const raw = fs.readFileSync(path.join(ROOT, "src/shared/assets/spacefix_index.bin"));
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const view = BinaryIndex.parseBinaryIndex(ab);
  const dict = new Dictionary(view);
  const sym = new SymSpell(view);
  const ranker = new CandidateRanker();
  return { raw, view, dict, sym, ranker };
}

function runWord(engine, word, customInputHandler = null) {
  let out = word;
  const orch = new ContentScriptOrchestrator({
    dictionary: engine.dict,
    symspell: engine.sym,
    ranker: engine.ranker,
    undoManager: new UndoManager(),
    exclusions: new ExclusionsGuard(),
    inputHandler: customInputHandler || {
      extractPrecedingWord: () => ({ word, startIndex: 0, endIndex: word.length }),
      replaceWord: (_el, rep) => { out = rep; return true; }
    },
    contractionsMap: CONTRACTIONS_MAP
  });
  orch.isInitialized = true;
  orch.handleKeyDown({
    key: " ",
    target: { tagName: "TEXTAREA", getAttribute: () => null },
    isComposing: false,
    preventDefault() {}
  });
  return out;
}

test("Phase 3A QA [SPFX v2 Budget & Dist Parity]: <= 22 MiB, 2^21 cliff & byte-identical chrome/edge/firefox assets", () => {
  const { raw, view } = loadEngine();
  assert.ok(raw.length <= 22 * 1024 * 1024, `spacefix_index.bin (${raw.length} B) must stay <= 22 MiB`);
  assert.equal(view.delTableCap, 2097152, "Deletion table must stay on 2^21 cliff (avoid 2^22 36 MiB jump)");
  assert.ok(view.wordCount >= 60000 && view.wordCount <= 95000, `Word count ${view.wordCount} out of [60k, 95k]`);

  const parityFiles = [
    "assets/spacefix_index.bin",
    "content/content_script.js",
    "content/engine/contractions.js",
    "content/engine/dictionary.js",
    "content/engine/ranking.js"
  ];
  for (const target of ["chrome", "edge", "firefox"]) {
    for (const rel of parityFiles) {
      const src = fs.readFileSync(path.join(ROOT, "src/shared", rel));
      const dst = fs.readFileSync(path.join(ROOT, "dist", target, rel));
      assert.equal(Buffer.compare(src, dst), 0, `dist/${target}/${rel} must match src/shared/${rel}`);
    }
  }
});

test("Phase 3A QA [550-Possessive Stress Gate]: 0.00% FP across 500 's + 50 s' + 3-char & contraction stems", () => {
  const engine = loadEngine();
  const dictJson = JSON.parse(fs.readFileSync(path.join(ROOT, "data_pipeline/output/dictionary.json"), "utf8"));
  const countLines = fs.readFileSync(path.join(ROOT, "data_pipeline/raw_wordlists/frequency/count_1w.txt"), "utf8").split(/\r?\n/);

  const top500 = [];
  for (const line of countLines) {
    const w = line.split("\t")[0];
    if (w && /^[a-z]{2,}$/.test(w) && Object.hasOwn(dictJson, w)) {
      top500.push(w);
      if (top500.length >= 500) break;
    }
  }

  const fails = [];
  for (const w of top500) {
    const p = `${w}'s`;
    const actual = runWord(engine, p);
    if (actual !== p) fails.push([p, actual]);
  }
  for (let i = 0; i < 50; i++) {
    const w = top500[i];
    const p = w.endsWith("s") ? `${w}'` : `${w}s'`;
    const actual = runWord(engine, p);
    if (actual !== p) fails.push([p, actual]);
  }
  assert.deepEqual(fails, [], `550-possessive scan expected 0% FP, got: ${JSON.stringify(fails.slice(0, 10))}`);

  // 3-char 's, contraction-stem 's, function-word typo stems & curly apostrophe casing
  const guarded = [
    "a's", "i's", "b's", "c's", "p's", "q's", "x's", "t's", "A's", "I's", "is'", "as'", "us'",
    "dont's", "didnt's", "doesnt's", "werent's", "couldnt's", "shouldnt's", "wouldnt's",
    "youve's", "isnt's", "arent's", "wasnt's", "havent's", "hadnt's", "ive's", "theyre's", "thats's",
    "oclock's", "teh's", "teh\u2019s", "adn's", "wiht's", "thsi's", "cna's", "nto's", "taht's"
  ];
  for (const tok of guarded) {
    assert.equal(runWord(engine, tok), tok, `Guarded possessive "${tok}" must not mutate`);
  }

  assert.equal(runWord(engine, "friemd's"), "friend's");
  assert.equal(runWord(engine, "friemd'S"), "friend's");
  assert.equal(runWord(engine, "FRIEMD'S"), "FRIEND'S");
  assert.equal(runWord(engine, "friemd\u2019S"), "friend\u2019s");
});

test("Phase 3A QA [Curly Apostrophe Undo & Prototype / Input Safety]: Zero infinite loops & zero TypeErrors", () => {
  const engine = loadEngine();

  // BUG-3A-01: curly apostrophe undo must populate normalized sessionRejections
  const el = {
    tagName: "TEXTAREA",
    value: "friemd\u2019s",
    selectionStart: 8,
    selectionEnd: 8,
    getAttribute: () => null,
    setRangeText(rep, s, e, mode) {
      this.value = this.value.slice(0, s) + rep + this.value.slice(e);
      if (mode === "end") this.selectionStart = this.selectionEnd = s + rep.length;
    },
    dispatchEvent() {}
  };
  const orch = new ContentScriptOrchestrator({
    dictionary: engine.dict,
    symspell: engine.sym,
    ranker: engine.ranker,
    undoManager: new UndoManager(),
    exclusions: new ExclusionsGuard(),
    inputHandler: {
      extractPrecedingWord: (t) => {
        const trimmed = t.value.trimEnd();
        return trimmed ? { word: trimmed, startIndex: 0, endIndex: trimmed.length } : null;
      },
      replaceWord: (t, rep, s, e) => { t.setRangeText(rep, s, e, "end"); return true; }
    },
    contractionsMap: CONTRACTIONS_MAP
  });
  orch.isInitialized = true;

  orch.handleKeyDown({ key: " ", target: el, isComposing: false, preventDefault() {} });
  assert.equal(el.value, "friend\u2019s");

  el.value += " ";
  el.selectionStart = el.selectionEnd = el.value.length;
  orch.handleKeyDown({ key: "Backspace", target: el, isComposing: false, preventDefault() {} });
  assert.equal(el.value, "friemd\u2019s");

  orch.handleKeyDown({ key: " ", target: el, isComposing: false, preventDefault() {} });
  assert.equal(el.value, "friemd\u2019s", "Second Spacebar after Backspace undo must not re-correct");

  // BUG-PROTO-01 & CODE-HARDENING-04
  assert.equal(Object.getPrototypeOf(CONTRACTIONS_MAP), null);
  for (const key of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
    assert.equal(runWord(engine, key), key);
  }
  for (const bad of [null, undefined, 0, 42, {}, [], true]) {
    assert.equal(engine.dict.has(bad), false);
    assert.equal(engine.dict.getFrequency(bad), 0);
  }
});

test("Phase 3A QA [Verified Top-20k FP Gate & Capitalized D2 >= 40%]: Precision and Lexicon Guards", () => {
  const engine = loadEngine();
  const dictJson = JSON.parse(fs.readFileSync(path.join(ROOT, "data_pipeline/output/dictionary.json"), "utf8"));
  const countLines = fs.readFileSync(path.join(ROOT, "data_pipeline/raw_wordlists/frequency/count_1w.txt"), "utf8").split(/\r?\n/);

  let verified5kFPs = 0;
  let verified20kFPs = 0;
  for (let i = 0; i < Math.min(20000, countLines.length); i++) {
    const w = countLines[i].split("\t")[0];
    if (!w || !/^[a-z]{3,}$/.test(w)) continue;
    if (!Object.hasOwn(dictJson, w)) continue;
    const out = runWord(engine, w);
    if (out !== w) {
      if (i < 5000) verified5kFPs++;
      verified20kFPs++;
    }
  }
  assert.ok(verified5kFPs <= 25, `Top-5k verified FP count (${verified5kFPs}) must be <= 0.5%`);
  assert.ok(verified20kFPs <= 100, `Top-20k verified FP count (${verified20kFPs}) must be <= 0.5%`);

  // Capitalized D2 recovery >= 40% across all Norvig 1+2 D2 items + short proper-noun protection
  let capTotal = 0;
  let capCorrect = 0;
  for (const rel of ["benchmarks/datasets/norvig/spell-testset1.txt", "benchmarks/datasets/norvig/spell-testset2.txt"]) {
    for (const line of fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/)) {
      if (!line.includes(":")) continue;
      const [expRaw, typosRaw] = line.split(":");
      const exp = expRaw.trim().toLowerCase();
      for (const tRaw of typosRaw.trim().split(/\s+/)) {
        const t = tRaw.toLowerCase();
        if (!t || engine.dict.has(t)) continue;
        if (engine.sym.damerauLevenshtein(t, exp, 5) === 2) {
          capTotal++;
          const capT = t[0].toUpperCase() + t.slice(1);
          if (runWord(engine, capT).toLowerCase() === exp) capCorrect++;
        }
      }
    }
  }
  const capPct = (capCorrect * 100) / capTotal;
  assert.ok(capPct >= 40.0, `Capitalized D2 accuracy ${capPct.toFixed(1)}% must be >= 40.0%`);

  for (const name of ["Dan", "Ben", "Tim", "Ron", "Kim", "Jon", "Noe", "Handel", "Geneva"]) {
    assert.equal(runWord(engine, name), name, `Proper name "${name}" must stay untouched`);
  }
});
