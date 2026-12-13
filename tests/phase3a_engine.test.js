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

function getLiveEngine() {
  const raw = fs.readFileSync(path.resolve("src/shared/assets/spacefix_index.bin"));
  const ab = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
    ? raw.buffer
    : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const view = BinaryIndex.parseBinaryIndex(ab);

  const dict = new Dictionary(view);
  const sym = new SymSpell(view);
  const ranker = new CandidateRanker();
  const orchestrator = new ContentScriptOrchestrator({
    dictionary: dict,
    symspell: sym,
    ranker,
    undoManager: new UndoManager(),
    exclusions: new ExclusionsGuard(),
    inputHandler: new StandardInputHandler(),
    contractionsMap: CONTRACTIONS_MAP
  });
  orchestrator.isInitialized = true;
  return { dict, sym, ranker, orchestrator };
}

class MockTextarea {
  constructor(val = "") {
    this.tagName = "TEXTAREA";
    this.value = val;
    this.selectionStart = val.length;
    this.selectionEnd = val.length;
  }
  getAttribute() { return null; }
  setRangeText(replacement, start, end, selectMode) {
    this.value = this.value.slice(0, start) + replacement + this.value.slice(end);
    if (selectMode === "end") {
      this.selectionStart = start + replacement.length;
      this.selectionEnd = start + replacement.length;
    }
  }
  dispatchEvent() {}
}

function spaceKey(target) {
  return {
    key: " ",
    target,
    isComposing: false,
    preventDefault() {}
  };
}

test("Phase 3A [BUG-PROTO-01]: Object.prototype keys ('constructor', 'toString', '__proto__') never crash or corrupt", () => {
  const { orchestrator, dict } = getLiveEngine();
  assert.equal(CONTRACTIONS_MAP["constructor"], undefined);
  assert.equal(CONTRACTIONS_MAP["toString"], undefined);

  for (const token of ["constructor", "toString", "valueOf", "__proto__"]) {
    const input = new MockTextarea(token);
    orchestrator.handleKeyDown(spaceKey(input));
    assert.equal(input.value, token, `Prototype token "${token}" must not throw or mutate`);
  }

  // Also test orchestrator explicitly passed a plain {} mock contractionsMap
  const plainOrch = new ContentScriptOrchestrator({
    dictionary: dict,
    symspell: getLiveEngine().sym,
    ranker: new CandidateRanker(),
    inputHandler: new StandardInputHandler(),
    contractionsMap: { dont: "don't" }
  });
  plainOrch.isInitialized = true;
  const protoInput = new MockTextarea("constructor");
  plainOrch.handleKeyDown(spaceKey(protoInput));
  assert.equal(protoInput.value, "constructor");
});

test("Phase 3A [Contractions]: 'lets' & all-caps 'IM' preserved while 'cant', 'wont', 'im', 'Im' expand", () => {
  const { orchestrator } = getLiveEngine();

  for (const untouched of ["lets", "Lets", "IM"]) {
    const input = new MockTextarea(untouched);
    orchestrator.handleKeyDown(spaceKey(input));
    assert.equal(input.value, untouched, `"${untouched}" must stay untouched`);
  }

  for (const [raw, expected] of [["im", "I'm"], ["Im", "I'm"], ["cant", "can't"], ["wont", "won't"], ["yall", "y'all"]]) {
    const input = new MockTextarea(raw);
    orchestrator.handleKeyDown(spaceKey(input));
    assert.equal(input.value, expected, `"${raw}" should expand to "${expected}"`);
  }
});

test("Phase 3A [Morphological Possessives]: valid 's / ’s / s' protected & stem typos safely corrected", () => {
  const { orchestrator, dict } = getLiveEngine();

  // Curly apostrophe normalization + non-string safety guard [CODE-HARDENING-04]
  assert.equal(dict.has("don\u2019t"), true);
  assert.equal(dict.has("it\u2019s"), true);
  for (const invalid of [null, undefined, 123, {}, ["the"]]) {
    assert.equal(dict.has(invalid), false);
    assert.equal(dict.getFrequency(invalid), 0);
  }

  // Valid possessives: standard, curly, 3-char s' (is'/as'/us'), single-letter 's [BUG-3A-03] & contraction/function-word stems [BUG-3A-02]
  const protectedTokens = [
    "friend's", "today's", "bro's", "dan's", "friend\u2019s", "friends'", "students'",
    "is'", "as'", "us'", "a's", "i's", "b's", "c's", "p's", "t's", "x's",
    "cant's", "dont's", "didnt's", "doesnt's", "werent's", "couldnt's", "shouldnt's",
    "wouldnt's", "youve's", "isnt's", "arent's", "wasnt's", "havent's", "hadnt's",
    "ive's", "theyre's", "thats's",
    "teh's", "adn's", "wiht's", "thsi's", "cna's", "nto's", "taht's", "oclock's"
  ];
  for (const valid of protectedTokens) {
    const input = new MockTextarea(valid);
    orchestrator.handleKeyDown(spaceKey(input));
    assert.equal(input.value, valid, `Possessive/guard token "${valid}" must stay untouched`);
  }

  // Safe stem correction re-attaching 's / 'S with clean suffix casing [BUG-3A-02]
  for (const [typo, expected] of [
    ["friemd's", "friend's"],
    ["Friemd's", "Friend's"],
    ["friemd'S", "friend's"],
    ["FRIEMD'S", "FRIEND'S"]
  ]) {
    const input = new MockTextarea(typo);
    orchestrator.handleKeyDown(spaceKey(input));
    assert.equal(input.value, expected, `"${typo}" -> "${expected}"`);
  }

  // Curly apostrophe stem correction + undo loop immunity [BUG-3A-01]
  const curlyOrch = new ContentScriptOrchestrator({
    dictionary: dict,
    symspell: getLiveEngine().sym,
    ranker: new CandidateRanker(),
    undoManager: new UndoManager(),
    exclusions: new ExclusionsGuard(),
    inputHandler: {
      extractPrecedingWord: (el) => {
        const trimmed = el.value.trimEnd();
        return trimmed ? { word: trimmed, startIndex: 0, endIndex: trimmed.length } : null;
      },
      replaceWord: (el, rep, s, e) => { el.setRangeText(rep, s, e, "end"); return true; }
    },
    contractionsMap: CONTRACTIONS_MAP
  });
  curlyOrch.isInitialized = true;
  const curlyTypo = new MockTextarea("friemd\u2019s");
  curlyOrch.handleKeyDown(spaceKey(curlyTypo));
  assert.equal(curlyTypo.value, "friend\u2019s", "Curly apostrophe stem correction must preserve ’s");

  // Simulate trailing space inserted by browser, then Backspace undo, then second Spacebar
  curlyTypo.value += " ";
  curlyTypo.selectionStart = curlyTypo.value.length;
  curlyTypo.selectionEnd = curlyTypo.value.length;
  curlyOrch.handleKeyDown({ key: "Backspace", target: curlyTypo, isComposing: false, preventDefault() {} });
  assert.equal(curlyTypo.value, "friemd\u2019s", "Undo must restore curly apostrophe original token");

  curlyOrch.handleKeyDown(spaceKey(curlyTypo));
  assert.equal(curlyTypo.value, "friemd\u2019s", "sessionRejections must block re-correcting curly apostrophe token [BUG-3A-01]");
});

test("Phase 3A [Capitalized D2 & Lexicon Coverage]: Safe Capitalized D2 recovery + weekdays/months/brands intact", () => {
  const { orchestrator } = getLiveEngine();

  // Safe Capitalized D2 (>=6 chars, sameFirst, freq >= 2M, margin >= 5x)
  for (const [typo, expected] of [
    ["Tommorow", "Tomorrow"],
    ["Independant", "Independent"]
  ]) {
    const input = new MockTextarea(typo);
    orchestrator.handleKeyDown(spaceKey(input));
    assert.equal(input.value, expected, `Capitalized D2 "${typo}" -> "${expected}"`);
  }

  // Valid short names, weekdays, months, nationalities, brands & abbreviations stay 100% untouched
  for (const safe of [
    "Dan", "Ben", "Tim", "english", "English", "american", "indian",
    "monday", "Monday", "sunday", "friday", "january", "february",
    "firefox", "paypal", "ebay", "dvd", "usa", "faq", "etc", "geneva", "desiccate"
  ]) {
    const input = new MockTextarea(safe);
    orchestrator.handleKeyDown(spaceKey(input));
    assert.equal(input.value, safe, `"${safe}" must remain untouched`);
  }
});
