import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import BinaryIndex from "../src/shared/content/engine/binary_index.js";
import { ContentScriptOrchestrator } from "../src/shared/content/content_script.js";
import { Dictionary } from "../src/shared/content/engine/dictionary.js";
import { SymSpell } from "../src/shared/content/engine/symspell.js";
import { CandidateRanker } from "../src/shared/content/engine/ranking.js";
import { ExclusionsGuard } from "../src/shared/content/dom/exclusions.js";
import { StandardInputHandler } from "../src/shared/content/dom/input_handler.js";
import { UndoManager } from "../src/shared/content/undo_manager.js";

const rawBin = fs.readFileSync(path.resolve("src/shared/assets/spacefix_index.bin"));
const abBin = rawBin.byteOffset === 0 && rawBin.byteLength === rawBin.buffer.byteLength
  ? rawBin.buffer
  : rawBin.buffer.slice(rawBin.byteOffset, rawBin.byteOffset + rawBin.byteLength);
const binView = BinaryIndex.parseBinaryIndex(abBin);

function createOrchestrator() {
  return new ContentScriptOrchestrator({
    dictionary: new Dictionary(binView),
    symspell: new SymSpell(binView),
    ranker: new CandidateRanker(),
    exclusions: new ExclusionsGuard(),
    inputHandler: new StandardInputHandler(),
    undoManager: new UndoManager()
  });
}

function createInputMock(initialValue = "", caret = initialValue.length, tagName = "TEXTAREA") {
  return {
    tagName,
    value: initialValue,
    selectionStart: caret,
    selectionEnd: caret,
    getAttribute: () => null,
    setRangeText(rep, start, end) {
      this.value = this.value.slice(0, start) + rep + this.value.slice(end);
    },
    dispatchEvent() {}
  };
}

function pressSpaceAndInsert(orch, el) {
  orch.handleKeyDown({ key: " ", target: el, preventDefault() {} });
  const pos = el.selectionStart;
  el.value = el.value.slice(0, pos) + " " + el.value.slice(pos);
  el.selectionStart = el.selectionEnd = pos + 1;
}

function pressBackspace(orch, el) {
  let defaultPrevented = false;
  orch.handleKeyDown({
    key: "Backspace",
    target: el,
    preventDefault() {
      defaultPrevented = true;
    }
  });
  return defaultPrevented;
}

test("Phase 1 [BUG-RT-01]: Non-element targets (document/window/text) never throw on Spacebar", () => {
  const guard = new ExclusionsGuard();
  assert.equal(guard.isElementExcluded({ nodeType: 9 }), false, "Document node must not throw");
  assert.equal(guard.isElementExcluded({}), false, "Window-like target without getAttribute must not throw");
  assert.equal(guard.isElementExcluded({ nodeType: 3, parentElement: null }), true, "Orphan text node excluded safely");

  const orch = createOrchestrator();
  orch.isInitialized = true;

  assert.doesNotThrow(() => {
    orch.handleKeyDown({ key: " ", target: { nodeType: 9 }, preventDefault() {} });
    orch.handleKeyDown({ key: " ", target: {}, preventDefault() {} });
    orch.handleKeyDown({ key: " ", target: { tagName: "DIV", isContentEditable: false }, preventDefault() {} });
  });
});

test("Phase 1 [BUG-RT-02]: Atomic Backspace undo cleanly restores trailing punctuation and removes phantom space", () => {
  const orch = createOrchestrator();
  orch.isInitialized = true;

  const cases = [
    { initial: "speling.", corrected: "spelling. ", restored: "speling." },
    { initial: "beleive:", corrected: "believe: ", restored: "beleive:" },
    { initial: "teh,", corrected: "the, ", restored: "teh," },
    { initial: "wrok!", corrected: "work! ", restored: "wrok!" }
  ];

  for (const tc of cases) {
    const el = createInputMock(tc.initial);
    pressSpaceAndInsert(orch, el);
    assert.equal(el.value, tc.corrected, `Expected Spacebar correction for "${tc.initial}"`);
    assert.equal(el.selectionStart, tc.corrected.length);

    const prevented = pressBackspace(orch, el);
    assert.equal(prevented, true, `Backspace undo must call preventDefault for "${tc.initial}"`);
    assert.equal(el.value, tc.restored, `Backspace undo must restore "${tc.restored}" without phantom space`);
    assert.equal(el.selectionStart, tc.restored.length, `Caret must rest right after "${tc.restored}"`);
  }

  // Mid-sentence trailing punctuation undo check (fresh orchestrator so sessionRejections is clean)
  const orchMid = createOrchestrator();
  orchMid.isInitialized = true;
  const mid = createInputMock("hello speling. world", "hello speling.".length);
  pressSpaceAndInsert(orchMid, mid);
  assert.equal(mid.value, "hello spelling.  world");
  assert.equal(mid.selectionStart, "hello spelling. ".length);

  const midPrevented = pressBackspace(orchMid, mid);
  assert.equal(midPrevented, true);
  assert.equal(mid.value, "hello speling. world");
  assert.equal(mid.selectionStart, "hello speling.".length);

  // Rejection memory check: pressing Spacebar again immediately after undo must not re-correct
  pressSpaceAndInsert(orchMid, mid);
  assert.equal(mid.value, "hello speling.  world");
});

test("Phase 1 [BUG-P1-01 & BUG-P1-02]: Build script ZIP verification handles binary PK\\x03\\x04 payloads and strips OS junk", () => {
  const pyScript = `
import os, shutil, tempfile, zipfile, sys
sys.path.insert(0, "scripts")
import build_extensions as be

with tempfile.TemporaryDirectory() as d:
    # 1. Binary payload containing PK\\x03\\x04 + backslash + invalid UTF-8 bytes
    src = os.path.join(d, "src")
    os.makedirs(src)
    with open(os.path.join(src, "manifest.json"), "w", encoding="utf-8") as f:
        f.write("{}")
    with open(os.path.join(src, "spacefix_index.bin"), "wb") as f:
        f.write(b"\\x00" * 64 + b"PK\\x03\\x04" + b"\\xaa\\xbb\\\\" * 16 + b"\\xff\\xfe")

    zpath = os.path.join(d, "binary_payload.zip")
    count = be.create_posix_zip(src, zpath)
    assert count == 2, f"Expected 2 files, got {count}"

    # 2. OS junk & store graphics filter check
    fake_shared = os.path.join(d, "shared")
    os.makedirs(os.path.join(fake_shared, "assets"))
    os.makedirs(os.path.join(fake_shared, "__pycache__"))
    for name in (".DS_Store", "Thumbs.db", "desktop.ini", "temp.swp", "assets/icon300.png", "assets/screenshot1.png", "assets/icon16.png", "__pycache__/x.pyc"):
        p = os.path.join(fake_shared, name)
        with open(p, "wb") as f:
            f.write(b"x")

    out_dir = os.path.join(d, "out")
    orig_shared = be.SHARED_DIR
    try:
        be.SHARED_DIR = fake_shared
        be.copy_shared_runtime(out_dir)
    finally:
        be.SHARED_DIR = orig_shared

    copied = []
    for r, _, fs in os.walk(out_dir):
        for fn in fs:
            copied.append(os.path.relpath(os.path.join(r, fn), out_dir).replace("\\\\", "/"))
    assert copied == ["assets/icon16.png"], f"Unexpected copied files: {copied}"
print("OK")
`;

  const pythonExe = fs.existsSync(path.resolve(".venv/Scripts/python.exe"))
    ? path.resolve(".venv/Scripts/python.exe")
    : "python";
  const output = execFileSync(pythonExe, ["-c", pyScript], { encoding: "utf8" }).trim();
  assert.equal(output, "OK");
});

test("Phase 1/2 Architecture Invariant: Unified src/shared content_script uses spacefix_index.bin and assets_store stays separated", () => {
  const cs = fs.readFileSync(path.resolve("src/shared/content/content_script.js"), "utf8");
  assert.ok(cs.includes('chrome.runtime.getURL("assets/spacefix_index.bin")'), "Unified content_script must load assets/spacefix_index.bin");
  assert.equal(cs.includes("symspell_index.json"), false, "Unified content_script must not reference symspell_index.json");

  assert.ok(fs.existsSync(path.resolve("assets_store/icon300.png")), "icon300.png must live in assets_store/");
  assert.ok(fs.existsSync(path.resolve("assets_store/screenshot1.png")), "screenshot1.png must live in assets_store/");
  assert.equal(fs.existsSync(path.resolve("src/shared/assets/icon300.png")), false, "icon300.png must not live in src/shared/assets/");
  assert.equal(fs.existsSync(path.resolve("src/shared/assets/screenshot1.png")), false, "screenshot1.png must not live in src/shared/assets/");
});
