import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import TokenUtils from "../src/shared/content/dom/token_utils.js";
import { StandardInputHandler } from "../src/shared/content/dom/input_handler.js";
import { ContentEditableAdapter } from "../src/shared/content/dom/content_editable.js";
import { UndoManager } from "../src/shared/content/undo_manager.js";
import { ExclusionsGuard } from "../src/shared/content/dom/exclusions.js";
import { ContentScriptOrchestrator } from "../src/shared/content/content_script.js";

const ROOT = process.cwd();

function makeEl(tag, attrs = {}, props = {}) {
  const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    getAttribute(name) {
      const key = name.toLowerCase();
      return attrMap.has(key) ? attrMap.get(key) : null;
    },
    focus() {},
    ...props
  };
}

function makeSelectionEnv(initialText, cursorOffset, hostAttrs = { contenteditable: "true" }) {
  const events = [];
  const host = makeEl("div", hostAttrs, {
    isContentEditable: hostAttrs.contenteditable !== "false",
    dispatchEvent(evt) {
      events.push(evt);
      return true;
    }
  });
  const textNode = {
    nodeType: 3,
    nodeValue: initialText,
    parentElement: host,
    parentNode: host,
    isConnected: true
  };
  host.childNodes = [textNode];

  const createRange = () => ({
    startContainer: textNode,
    startOffset: cursorOffset,
    endContainer: textNode,
    endOffset: cursorOffset,
    setStart(n, o) { this.startContainer = n; this.startOffset = o; },
    setEnd(n, o) { this.endContainer = n; this.endOffset = o; },
    collapse(toStart) {
      if (toStart) { this.endContainer = this.startContainer; this.endOffset = this.startOffset; }
      else { this.startContainer = this.endContainer; this.startOffset = this.endOffset; }
    }
  });

  const sel = {
    rangeCount: 1,
    anchorNode: textNode,
    anchorOffset: cursorOffset,
    focusNode: textNode,
    focusOffset: cursorOffset,
    _range: null,
    get isCollapsed() {
      return this.anchorNode === this.focusNode && this.anchorOffset === this.focusOffset;
    },
    getRangeAt(i) {
      if (i !== 0) throw new RangeError("bad index");
      if (this._range) return this._range;
      const r = createRange();
      r.setStart(this.anchorNode, this.anchorOffset);
      r.setEnd(this.focusNode, this.focusOffset);
      return r;
    },
    removeAllRanges() { this.rangeCount = 0; this._range = null; },
    addRange(r) {
      this.rangeCount = 1;
      this._range = r;
      this.anchorNode = r.startContainer;
      this.anchorOffset = r.startOffset;
      this.focusNode = r.endContainer;
      this.focusOffset = r.endOffset;
    },
    collapseToEnd() {
      this.anchorNode = this.focusNode;
      this.anchorOffset = this.focusOffset;
    }
  };

  return { host, textNode, sel, events, createRange };
}

test("Phase 3B QA [TokenUtils & Unicode NFD/NFC + ContentEditable Parity]", () => {
  const ih = new StandardInputHandler();
  const ce = new ContentEditableAdapter();

  // NFC and NFD accented words must never split into ASCII suffixes
  for (const tok of ["über", "résume", "re\u0301sume", "façade", "cafe\u0301", "u\u0308ber.", "re\u0301sume!"]) {
    assert.equal(TokenUtils.extractPrecedingTokenSpan(tok, tok.length), null, `Must ignore Unicode token "${tok}"`);
    const inputEl = makeEl("textarea", {}, { value: tok, selectionStart: tok.length, selectionEnd: tok.length });
    assert.equal(ih.extractPrecedingWord(inputEl), null);
  }

  // BUG-3B-01: Element container caret at offset 0 must return null; offset 1 extracts preceding text node
  const prevSel = globalThis.getSelection;
  const prevDoc = globalThis.document;
  try {
    const { host, textNode, sel, createRange } = makeSelectionEnv("teh", 0);
    globalThis.document = { createRange };
    globalThis.getSelection = () => ({
      isCollapsed: true,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: host, startOffset: 0 })
    });
    assert.equal(ce.extractPrecedingWord(host), null, "Offset 0 on host element must abort cleanly");

    globalThis.getSelection = () => ({
      isCollapsed: true,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: host, startOffset: 1 })
    });
    const ext = ce.extractPrecedingWord(host);
    assert.equal(ext.word, "teh");
    assert.equal(ext.textNode, textNode);

    // contenteditable variants: "", "plaintext-only", "true", "false"
    assert.equal(ce.isContentEditable(makeEl("div", { contenteditable: "" })), true);
    assert.equal(ce.isContentEditable(makeEl("div", { contenteditable: "plaintext-only" })), true);
    assert.equal(ce.isContentEditable(makeEl("div", { contenteditable: "false" })), false);

    // Split inline <span> vs block <p> boundaries
    const spanA = { nodeType: 3, nodeValue: "spe" };
    const spanB = { nodeType: 3, nodeValue: "ling" };
    const spanElA = makeEl("span", {}, { childNodes: [spanA] });
    const spanElB = makeEl("span", {}, { childNodes: [spanB], previousSibling: spanElA });
    spanElA.nextSibling = spanElB;
    spanA.parentElement = spanElA;
    spanB.parentElement = spanElB;
    const ceHost = makeEl("div", { contenteditable: "true" }, { isContentEditable: true, childNodes: [spanElA, spanElB] });
    spanElA.parentElement = ceHost;
    spanElB.parentElement = ceHost;

    sel.anchorNode = spanB;
    sel.anchorOffset = 4;
    sel.focusNode = spanB;
    sel.focusOffset = 4;
    sel._range = null;
    globalThis.getSelection = () => sel;
    assert.equal(ce.extractPrecedingWord(ceHost), null, "Split inline span must not extract partial word");

    const p1 = makeEl("p", {}, { childNodes: [{ nodeType: 3, nodeValue: "hello" }] });
    const p2Node = { nodeType: 3, nodeValue: "speling" };
    const p2 = makeEl("p", {}, { childNodes: [p2Node], previousSibling: p1 });
    p1.nextSibling = p2;
    p2Node.parentElement = p2;
    const blockHost = makeEl("div", { contenteditable: "true" }, { isContentEditable: true, childNodes: [p1, p2] });
    p1.parentElement = blockHost;
    p2.parentElement = blockHost;
    sel.anchorNode = p2Node;
    sel.anchorOffset = 7;
    sel.focusNode = p2Node;
    sel.focusOffset = 7;
    assert.equal(ce.extractPrecedingWord(blockHost)?.word, "speling", "Block boundary <p> must allow extraction");
  } finally {
    globalThis.getSelection = prevSel;
    globalThis.document = prevDoc;
  }
});

test("Phase 3B QA [UndoManager Strategy A vs Strategy B Isolation & Selection Collapse]", () => {
  const prevSel = globalThis.getSelection;
  const prevDoc = globalThis.document;
  const prevInputEvent = globalThis.InputEvent;
  globalThis.InputEvent = class MockInputEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  try {
    // Strategy A: uncoalesced space stripped + selection strictly collapsed
    const envA = makeSelectionEnv("the. ", 5);
    const execCalls = [];
    globalThis.getSelection = () => envA.sel;
    globalThis.document = {
      createRange: envA.createRange,
      execCommand(cmd) {
        execCalls.push(cmd);
        if (cmd === "undo") {
          envA.textNode.nodeValue = "teh. ";
          return true;
        }
        if (cmd === "delete") {
          const r = envA.sel.getRangeAt(0);
          const v = envA.textNode.nodeValue;
          envA.textNode.nodeValue = v.slice(0, r.startOffset) + v.slice(r.endOffset);
          return true;
        }
        return false;
      }
    };
    const umA = new UndoManager();
    umA.record(envA.host, "teh", "the", 0, 3, true, { textNode: envA.textNode, trailingPunct: "." }, "execCommand");
    assert.equal(umA.undo(envA.host), true);
    assert.equal(envA.textNode.nodeValue, "teh.");
    assert.equal(envA.sel.isCollapsed, true, "Strategy A undo must collapse selection (no blue highlight)");
    assert.equal(envA.sel.anchorOffset, 4);
    assert.ok(execCalls.includes("undo"));

    // Strategy B: NEVER calls execCommand, aborts on DOM mutation, fires InputEvent on clean restore
    const envB = makeSelectionEnv("spelling. ", 10);
    let execCalledInB = false;
    globalThis.getSelection = () => envB.sel;
    globalThis.document = {
      createRange: envB.createRange,
      execCommand() { execCalledInB = true; return true; }
    };
    const umB = new UndoManager();
    umB.record(envB.host, "speling", "spelling", 0, 7, true, { textNode: envB.textNode, trailingPunct: "." }, "domTextNode");
    assert.equal(umB.undo(envB.host), true);
    assert.equal(execCalledInB, false, "Strategy B must NEVER call execCommand");
    assert.equal(envB.textNode.nodeValue, "speling.");
    assert.equal(envB.sel.isCollapsed, true);
    assert.equal(envB.events.at(-1)?.inputType, "historyUndo");

    // Strategy B aborts cleanly if host mutated nodeValue
    const envMut = makeSelectionEnv("changed. ", 9);
    globalThis.getSelection = () => envMut.sel;
    const umMut = new UndoManager();
    umMut.record(envMut.host, "speling", "spelling", 0, 7, true, { textNode: envMut.textNode, trailingPunct: "." }, "domTextNode");
    assert.equal(umMut.undo(envMut.host), false);
    assert.equal(envMut.textNode.nodeValue, "changed. ");
  } finally {
    globalThis.getSelection = prevSel;
    globalThis.document = prevDoc;
    globalThis.InputEvent = prevInputEvent;
  }
});

test("Phase 3B QA [Exclusions, Enter Deferral, Manifest & Multi-Target Dist Parity]", () => {
  const ex = new ExclusionsGuard();
  assert.equal(ex.isElementExcluded(makeEl("input", {}, { readOnly: true })), true);
  assert.equal(ex.isElementExcluded(makeEl("textarea", {}, { disabled: true })), true);
  assert.equal(ex.isElementExcluded(makeEl("input", { inputmode: "numeric" })), true);
  assert.equal(ex.isElementExcluded(makeEl("input", { autocomplete: "one-time-code" })), true);
  assert.equal(ex.isElementExcluded(makeEl("input", { autocomplete: "cc-number" })), true);
  assert.equal(ex.isElementExcluded(makeEl("input", { spellcheck: "false" })), true);
  assert.equal(ex.isElementExcluded(makeEl("div", { spellcheck: "false", contenteditable: "" })), false);
  assert.equal(ex.isElementExcluded(makeEl("div", { spellcheck: "false", contenteditable: "plaintext-only" })), false);

  // Enter-submit remains deferred
  const el = makeEl("textarea", {}, { value: "teh", selectionStart: 3, selectionEnd: 3 });
  const orch = new ContentScriptOrchestrator({
    dictionary: { has: () => false, restoreCase: (_o, r) => r },
    symspell: { lookup: () => [{ word: "the", distance: 1, frequency: 1e9, wordId: 1 }] },
    ranker: { rank: () => "the" },
    undoManager: new UndoManager(),
    exclusions: ex,
    inputHandler: new StandardInputHandler()
  });
  orch.isInitialized = true;
  orch.handleKeyDown({ key: "Enter", target: el, isComposing: false, preventDefault() {} });
  assert.equal(el.value, "teh", "Enter key must remain deferred and never autocorrect");

  // Dist manifest & Phase 3B file parity across chrome / edge / firefox
  const phase3BFiles = [
    "content/dom/token_utils.js",
    "content/dom/input_handler.js",
    "content/dom/content_editable.js",
    "content/dom/exclusions.js",
    "content/undo_manager.js",
    "content/content_script.js",
    "popup/popup.html",
    "popup/popup.css",
    "popup/popup.js"
  ];
  for (const target of ["chrome", "edge", "firefox"]) {
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, "dist", target, "manifest.json"), "utf8"));
    assert.deepEqual(m.permissions, ["storage"], `${target} permissions must stay storage-only`);
    assert.equal(m.content_scripts[0].all_frames, true, `${target} all_frames must be true`);
    const js = m.content_scripts[0].js;
    const tuIdx = js.indexOf("content/dom/token_utils.js");
    assert.ok(tuIdx !== -1 && tuIdx < js.indexOf("content/dom/input_handler.js") && tuIdx < js.indexOf("content/dom/content_editable.js"));
    for (const rel of phase3BFiles) {
      assert.equal(
        Buffer.compare(
          fs.readFileSync(path.join(ROOT, "src/shared", rel)),
          fs.readFileSync(path.join(ROOT, "dist", target, rel))
        ),
        0,
        `dist/${target}/${rel} must match src/shared/${rel}`
      );
    }
  }
});
