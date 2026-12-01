import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import BinaryIndex from "../../src/shared/content/engine/binary_index.js";
import { Dictionary } from "../../src/shared/content/engine/dictionary.js";
import { SymSpell } from "../../src/shared/content/engine/symspell.js";
import { CandidateRanker } from "../../src/shared/content/engine/ranking.js";

test("Integration: End-to-end correction with real 85k assets", () => {
  const binPath = path.resolve("src/shared/assets/spacefix_index.bin");
  assert.ok(fs.existsSync(binPath), "spacefix_index.bin must exist");

  const raw = fs.readFileSync(binPath);
  const ab = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
    ? raw.buffer
    : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const binView = BinaryIndex.parseBinaryIndex(ab);

  const dict = new Dictionary(binView);
  const sym = new SymSpell(binView);
  const ranker = new CandidateRanker();

  const correctWord = (typo) => {
    if (dict.has(typo)) return typo;
    const candidates = sym.lookup(typo);
    const best = ranker.rank(typo, candidates, dict);
    return best || typo;
  };

  // Test classic typos
  assert.equal(correctWord("speling"), "spelling");
  assert.equal(correctWord("Speling"), "Spelling");
  assert.equal(correctWord("hllo"), "hello");
  assert.equal(correctWord("teh"), "the");
  assert.equal(correctWord("wrok"), "work");
  assert.equal(correctWord("definately"), "definitely");

  // Test that valid words are untouched
  assert.equal(correctWord("doing"), "doing");
  assert.equal(correctWord("ding"), "ding");
  assert.equal(correctWord("work"), "work");
  assert.equal(correctWord("the"), "the");

  // Test modern slang is untouched
  assert.equal(correctWord("lol"), "lol");
  assert.equal(correctWord("idk"), "idk");
  assert.equal(correctWord("bruh"), "bruh");
  assert.equal(correctWord("wifi"), "wifi");
});
