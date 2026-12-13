import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, "..");

import TokenUtils from "../src/shared/content/dom/token_utils.js";
import { StandardInputHandler } from "../src/shared/content/dom/input_handler.js";
import { ContentEditableAdapter } from "../src/shared/content/dom/content_editable.js";
import { UndoManager } from "../src/shared/content/undo_manager.js";
import { ExclusionsGuard } from "../src/shared/content/dom/exclusions.js";
import { ContentScriptOrchestrator } from "../src/shared/content/content_script.js";
import { CandidateRanker } from "../src/shared/content/engine/ranking.js";

function createMockElement(tagName, attrs = {}, props = {}) {
  const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), v]));
  const listeners = new Map();
  return {
    tagName: tagName.toUpperCase(),
    nodeType: 1,
    attributes: Array.from(attrMap.entries()).map(([name, value]) => ({ name, value })),
    getAttribute(name) {
      const key = name.toLowerCase();
      return attrMap.has(key) ? attrMap.get(key) : null;
    },
    setAttribute(name, val) {
      attrMap.set(name.toLowerCase(), String(val));
    },
    hasAttribute(name) {
      return attrMap.has(name.toLowerCase());
    },
    closest(selector) {
      if (typeof props.closest === "function") return props.closest(selector);
      const parts = selector.split(",").map((s) => s.trim());
      for (const p of parts) {
        if (p === '[contenteditable="true"]' && attrMap.get("contenteditable") === "true") return this;
        if (p === '[contenteditable=""]' && attrMap.get("contenteditable") === "") return this;
        if (p === '[contenteditable="plaintext-only"]' && attrMap.get("contenteditable") === "plaintext-only") return this;
      }
      return this.parentElement ? this.parentElement.closest?.(selector) || null : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      this._lastDispatchedEvent = evt;
      const list = listeners.get(evt?.type) || [];
      for (const fn of list) fn(evt);
      return true;
    },
    focus() {},
    ...props
  };
}

function createSelectionDomEnv(initialText, cursorOffset, hostAttrs = { contenteditable: "true" }) {
  const host = createMockElement("div", hostAttrs, { isContentEditable: hostAttrs.contenteditable !== "false" });
  const textNode = {
    nodeType: 3,
    nodeValue: initialText,
    parentElement: host,
    parentNode: host
  };
  host.childNodes = [textNode];
  host.firstChild = textNode;

  const selectionState = {
    rangeCount: 1,
    anchorNode: textNode,
    anchorOffset: cursorOffset,
    focusNode: textNode,
    focusOffset: cursorOffset,
    get isCollapsed() {
      return this.anchorNode === this.focusNode && this.anchorOffset === this.focusOffset;
    },
    _range: null,
    getRangeAt(idx) {
      if (idx !== 0) throw new RangeError("bad index");
      if (this._range) return this._range;
      const r = createRange();
      r.setStart(this.anchorNode, this.anchorOffset);
      r.setEnd(this.focusNode, this.focusOffset);
      return r;
    },
    removeAllRanges() {
      this.rangeCount = 0;
      this._range = null;
    },
    addRange(r) {
      this.rangeCount = 1;
      this._range = r;
      this.anchorNode = r.startContainer;
      this.anchorOffset = r.startOffset;
      this.focusNode = r.endContainer;
      this.focusOffset = r.endOffset;
    },
    collapse(node, offset) {
      const r = createRange();
      r.setStart(node, offset);
      r.setEnd(node, offset);
      this.addRange(r);
    }
  };

  function createRange() {
    return {
      startContainer: textNode,
      startOffset: cursorOffset,
      endContainer: textNode,
      endOffset: cursorOffset,
      setStart(n, o) {
        this.startContainer = n;
        this.startOffset = o;
      },
      setEnd(n, o) {
        this.endContainer = n;
        this.endOffset = o;
      },
      collapse(toStart) {
        if (toStart) {
          this.endContainer = this.startContainer;
          this.endOffset = this.startOffset;
        } else {
          this.startContainer = this.endContainer;
          this.startOffset = this.endOffset;
        }
      },
      deleteContents() {
        const s = this.startOffset;
        const e = this.endOffset;
        if (this.startContainer === this.endContainer && this.startContainer.nodeType === 3) {
          const val = this.startContainer.nodeValue;
          this.startContainer.nodeValue = val.slice(0, s) + val.slice(e);
          this.endOffset = s;
        }
      },
      insertNode(node) {
        if (this.startContainer.nodeType === 3) {
          const val = this.startContainer.nodeValue;
          this.startContainer.nodeValue = val.slice(0, this.startOffset) + node.nodeValue + val.slice(this.startOffset);
          this.startOffset += node.nodeValue.length;
          this.endOffset = this.startOffset;
        }
      }
    };
  }

  return { host, textNode, selectionState, createRange };
}

test("TokenUtils & DOM Handlers: Unicode guard, trailing punct, URL/code guards & curly quotes", () => {
  const ih = new StandardInputHandler();

  // Accented / non-ASCII tokens (NFC and NFD decomposed combining marks \p{M}) must NOT split into ASCII suffixes
  for (const unicodeToken of ["über", "résume", "façade", "café", "re\u0301sume", "cafe\u0301", "e\u0301tude"]) {
    assert.equal(TokenUtils.extractPrecedingTokenSpan(unicodeToken, unicodeToken.length), null);
    assert.equal(TokenUtils.extractPrecedingTokenSpan(`${unicodeToken}.`, unicodeToken.length + 1), null);
    const el = createMockElement("input", {}, { value: unicodeToken, selectionStart: unicodeToken.length, selectionEnd: unicodeToken.length });
    assert.equal(ih.extractPrecedingWord(el), null);
  }
  assert.equal(TokenUtils.extractPrecedingTokenSpan("re\u0301sume", 2), null, "Mid-word caret before combining mark must abort");

  // Trailing punctuation preserved cleanly with tight word range
  const punctSpan = TokenUtils.extractPrecedingTokenSpan("speling.", 8);
  assert.deepEqual(punctSpan, { word: "speling", startIndex: 0, endIndex: 7, trailingPunct: "." });

  // Curly apostrophes work identically
  const curly = TokenUtils.extractPrecedingTokenSpan("let\u2019s", 5);
  assert.deepEqual(curly, { word: "let\u2019s", startIndex: 0, endIndex: 5 });

  // URL, email, domain & code delimiters ignored
  for (const skip of ["https://exmaple.com", "www.tset.org", "dev@exmaple.com", "user_speling", "order-id", "path/file"]) {
    assert.equal(TokenUtils.extractPrecedingTokenSpan(skip, skip.length), null, `Expected null for ${skip}`);
  }

  // StandardInputHandler parity with TokenUtils on mid-word cursor
  const midInput = createMockElement("textarea", {}, { value: "tehre", selectionStart: 2, selectionEnd: 2 });
  assert.equal(ih.extractPrecedingWord(midInput), null);

  // ContentEditable variants
  const ceEmpty = createMockElement("div", { contenteditable: "" }, { isContentEditable: true });
  const cePlain = createMockElement("div", { contenteditable: "plaintext-only" }, { isContentEditable: true });
  const ceFalse = createMockElement("div", { contenteditable: "false" }, { isContentEditable: false });
  assert.equal(TokenUtils.isContentEditableElement(ceEmpty), true);
  assert.equal(TokenUtils.isContentEditableElement(cePlain), true);
  assert.equal(TokenUtils.isContentEditableElement(ceFalse), false);
});

test("ContentEditableAdapter: split inline <span> boundaries abort cleanly while block boundaries allow extraction", () => {
  const ce = new ContentEditableAdapter();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetSelection = globalThis.getSelection;

  try {
    // 1. <span>spe</span><span>ling</span> -> sibling lookback must abort!
    const host = createMockElement("div", { contenteditable: "plaintext-only" }, { isContentEditable: true });
    const span1 = createMockElement("span", {}, { parentElement: host, parentNode: host });
    const t1 = { nodeType: 3, nodeValue: "spe", parentElement: span1, parentNode: span1 };
    span1.firstChild = t1;
    span1.lastChild = t1;
    span1.childNodes = [t1];

    const span2 = createMockElement("span", {}, { parentElement: host, parentNode: host });
    const wrapper = createMockElement("em", {}, { parentElement: span2, parentNode: span2 });
    const t2 = { nodeType: 3, nodeValue: "ling", parentElement: wrapper, parentNode: wrapper };
    wrapper.firstChild = t2;
    wrapper.lastChild = t2;
    wrapper.childNodes = [t2];
    span2.firstChild = wrapper;
    span2.lastChild = wrapper;
    span2.childNodes = [wrapper];

    span1.nextSibling = span2;
    span2.previousSibling = span1;
    host.childNodes = [span1, span2];

    const makeSel = (node, off) => () => ({
      isCollapsed: true,
      rangeCount: 1,
      anchorNode: node,
      anchorOffset: off,
      getRangeAt: () => ({ startContainer: node, startOffset: off, endContainer: node, endOffset: off })
    });

    globalThis.getSelection = makeSel(t2, 4);
    globalThis.document = {
      activeElement: host,
      getSelection: globalThis.getSelection
    };
    globalThis.window = { getSelection: globalThis.getSelection };

    assert.equal(ce.isContentEditable(host), true);
    assert.equal(ce.extractPrecedingWord(host), null, "Split inline spans must not mutate partial suffix");

    // 2. Adjacent block elements <div>foo</div><div>teh</div> -> block boundary stops lookback -> extracts "teh"
    const blockHost = createMockElement("div", { contenteditable: "" }, { isContentEditable: true });
    const block1 = createMockElement("div", {}, { parentElement: blockHost, parentNode: blockHost });
    const b1Text = { nodeType: 3, nodeValue: "foo", parentElement: block1, parentNode: block1 };
    block1.lastChild = b1Text;
    const block2 = createMockElement("div", {}, { parentElement: blockHost, parentNode: blockHost });
    const b2Text = { nodeType: 3, nodeValue: "teh", parentElement: block2, parentNode: block2 };
    block2.firstChild = b2Text;
    block2.lastChild = b2Text;
    block1.nextSibling = block2;
    block2.previousSibling = block1;

    globalThis.getSelection = makeSel(b2Text, 3);
    globalThis.document = {
      activeElement: blockHost,
      getSelection: globalThis.getSelection
    };
    globalThis.window = { getSelection: globalThis.getSelection };

    const extracted = ce.extractPrecedingWord(blockHost);
    assert.equal(extracted?.word, "teh");
    assert.equal(extracted?.startIndex, 0);
    assert.equal(extracted?.endIndex, 3);

    // 3. hello<br>teh -> <br> acts as line boundary so "teh" still extracts cleanly
    const brHost = createMockElement("div", { contenteditable: "true" }, { isContentEditable: true });
    const brPrevText = { nodeType: 3, nodeValue: "hello", parentElement: brHost, parentNode: brHost };
    const brNode = createMockElement("br", {}, { parentElement: brHost, parentNode: brHost });
    const brCurText = { nodeType: 3, nodeValue: "teh", parentElement: brHost, parentNode: brHost };
    brPrevText.nextSibling = brNode;
    brNode.previousSibling = brPrevText;
    brNode.nextSibling = brCurText;
    brCurText.previousSibling = brNode;

    globalThis.getSelection = makeSel(brCurText, 3);
    globalThis.document = {
      activeElement: brHost,
      getSelection: globalThis.getSelection
    };
    globalThis.window = { getSelection: globalThis.getSelection };
    assert.equal(ce.extractPrecedingWord(brHost)?.word, "teh");

    // 4. BUG-3B-01: Element-container caret at (host, 0) must abort cleanly (before "teh"), while (host, 1) extracts "teh"
    const elemHost = createMockElement("div", { contenteditable: "true" }, { isContentEditable: true });
    const childText = { nodeType: 3, nodeValue: "teh", parentElement: elemHost, parentNode: elemHost };
    elemHost.childNodes = [childText];
    globalThis.getSelection = makeSel(elemHost, 0);
    globalThis.document = {
      activeElement: elemHost,
      getSelection: globalThis.getSelection
    };
    globalThis.window = { getSelection: globalThis.getSelection };
    assert.equal(ce.extractPrecedingWord(elemHost), null, "Element container offset 0 must not extract following text node");

    globalThis.getSelection = makeSel(elemHost, 1);
    globalThis.document.getSelection = globalThis.getSelection;
    globalThis.window.getSelection = globalThis.getSelection;
    assert.equal(ce.extractPrecedingWord(elemHost)?.word, "teh");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getSelection = prevGetSelection;
  }
});

test("UndoManager Strategy A vs Strategy B: collapsed caret, trailing punct, uncoalesced space, and DOM mutation abort", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetSelection = globalThis.getSelection;
  const prevInputEvent = globalThis.InputEvent;

  try {
    globalThis.InputEvent = class MockInputEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
        this.inputType = init.inputType || "";
      }
    };

    // --- Strategy A: execCommand coalesced + uncoalesced space + mandatory collapsed caret ---
    const { host, textNode, selectionState, createRange } = createSelectionDomEnv("the ", 4);
    const execCalls = [];
    globalThis.document = {
      activeElement: host,
      createRange,
      createTextNode: (v) => ({ nodeType: 3, nodeValue: v }),
      execCommand(cmd, _ui, val) {
        execCalls.push({ cmd, val });
        if (cmd === "undo") {
          if (textNode.nodeValue === "the ") {
            // Simulate uncoalesced Undo step 1: pops only space first
            textNode.nodeValue = "the";
            selectionState.anchorOffset = 3;
            selectionState.focusOffset = 3;
            return true;
          }
          if (textNode.nodeValue === "the") {
            // Undo step 2 restores original word AND leaves full blue selection [0..3]
            textNode.nodeValue = "teh";
            selectionState.anchorOffset = 0;
            selectionState.focusOffset = 3;
            return true;
          }
        }
        return false;
      }
    };
    globalThis.getSelection = () => selectionState;
    globalThis.window = { getSelection: globalThis.getSelection };

    const undoA = new UndoManager();
    undoA.record(host, "teh", "the", 0, 3, true, { textNode, trailingPunct: "" }, "execCommand");
    const okA = undoA.undo(host);
    assert.equal(okA, true);
    assert.equal(textNode.nodeValue, "teh");
    assert.equal(selectionState.isCollapsed, true, "Strategy A must never leave blue range highlight");
    assert.equal(selectionState.anchorOffset, 3);
    assert.equal(execCalls.filter((c) => c.cmd === "undo").length, 2);

    // --- Strategy B: domTextNode never invokes execCommand("undo") and preserves trailingPunct ---
    const envB = createSelectionDomEnv("spelling. ", 10, { contenteditable: "plaintext-only" });
    let execCommandCalledInB = false;
    globalThis.document = {
      activeElement: envB.host,
      createRange: envB.createRange,
      execCommand() {
        execCommandCalledInB = true;
        return true;
      }
    };
    globalThis.getSelection = () => envB.selectionState;
    globalThis.window = { getSelection: globalThis.getSelection };

    const undoB = new UndoManager();
    undoB.record(envB.host, "speling", "spelling", 0, 7, true, {
      textNode: envB.textNode,
      trailingPunct: "."
    }, "domTextNode");
    const okB = undoB.undo(envB.host);
    assert.equal(okB, true);
    assert.equal(execCommandCalledInB, false, "Strategy B must NEVER call document.execCommand");
    assert.equal(envB.textNode.nodeValue, "speling.");
    assert.equal(envB.selectionState.isCollapsed, true);
    assert.equal(envB.selectionState.anchorOffset, 8); // "speling." length
    assert.equal(envB.host._lastDispatchedEvent?.inputType, "historyUndo");

    // --- Strategy B: aborts safely if framework asynchronously mutated text ---
    const envMutated = createSelectionDomEnv("changed! ", 9, { contenteditable: "plaintext-only" });
    globalThis.document = { activeElement: envMutated.host, createRange: envMutated.createRange };
    globalThis.getSelection = () => envMutated.selectionState;
    globalThis.window = { getSelection: globalThis.getSelection };
    const undoMut = new UndoManager();
    undoMut.record(envMutated.host, "speling", "spelling", 0, 7, true, {
      textNode: envMutated.textNode,
      trailingPunct: ""
    }, "domTextNode");
    assert.equal(undoMut.undo(envMutated.host), false);
    assert.equal(envMutated.textNode.nodeValue, "changed! ");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getSelection = prevGetSelection;
    globalThis.InputEvent = prevInputEvent;
  }
});

test("ExclusionsGuard: readOnly, disabled, OTP, credit-card autocomplete, inputmode=numeric, spellcheck=false", () => {
  const guard = new ExclusionsGuard();

  assert.equal(guard.isElementExcluded(createMockElement("input", { readonly: "" }, { readOnly: true })), true);
  assert.equal(guard.isElementExcluded(createMockElement("input", { disabled: "" }, { disabled: true })), true);
  assert.equal(guard.isElementExcluded(createMockElement("input", { autocomplete: "one-time-code" })), true);
  assert.equal(guard.isElementExcluded(createMockElement("input", { autocomplete: "cc-number" })), true);
  assert.equal(guard.isElementExcluded(createMockElement("input", { autocomplete: "cc-csc" })), true);
  assert.equal(guard.isElementExcluded(createMockElement("input", { autocomplete: "new-password" })), true);
  assert.equal(guard.isElementExcluded(createMockElement("input", { inputmode: "numeric" })), true);

  // Allowed regular input
  assert.equal(guard.isElementExcluded(createMockElement("input", { type: "text", autocomplete: "username" })), false);

  // Regular textarea with spellcheck="false" is excluded; contenteditable="" / "plaintext-only" keep spellcheck="false" exemption (e.g. Gmail/Docs/chat editors)
  assert.equal(guard.isElementExcluded(createMockElement("textarea", { spellcheck: "false" })), true);
  const cePlainDisabled = createMockElement("div", { contenteditable: "plaintext-only", spellcheck: "false" }, { isContentEditable: true });
  const ceEmptyDisabled = createMockElement("div", { contenteditable: "", spellcheck: "false" }, { isContentEditable: true });
  assert.equal(guard.isElementExcluded(cePlainDisabled), false);
  assert.equal(guard.isElementExcluded(ceEmptyDisabled), false);
});

test("ContentScriptOrchestrator: atomic cross-tab stats, disabledHosts mute, and Enter still deferred", () => {
  const prevChrome = globalThis.chrome;
  const prevLocation = globalThis.location;

  try {
    const store = {
      enabled: true,
      disabledHosts: [],
      stats: { corrections: 5, undos: 1 }
    };
    const changeListeners = [];
    const sets = [];

    globalThis.chrome = {
      storage: {
        local: {
          get(keys, cb) {
            const out = {};
            for (const k of keys) out[k] = store[k];
            cb(out);
          },
          set(patch, cb) {
            Object.assign(store, patch);
            sets.push(patch);
            const changes = {};
            for (const [k, v] of Object.entries(patch)) {
              changes[k] = { newValue: v };
            }
            for (const fn of changeListeners) fn(changes, "local");
            if (cb) cb();
          }
        },
        onChanged: {
          addListener(fn) {
            changeListeners.push(fn);
          }
        }
      }
    };
    globalThis.location = { hostname: "docs.example.com" };

    const orch = new ContentScriptOrchestrator();
    // Tiny dictionary + symspell stub so "teh" -> "the"
    orch.dict = {
      has: (w) => w === "the",
      getFrequency: () => 500000,
      restoreCase: (_orig, w) => w
    };
    orch.sym = { lookup: (w) => (w === "teh" ? [{ word: "the", distance: 1, frequency: 500000 }] : []) };
    orch.ranker = new CandidateRanker();
    orch.inputHandler = new StandardInputHandler();
    orch.exclusions = new ExclusionsGuard();
    orch.undoManager = new UndoManager();
    orch.isInitialized = true;

    const inputEl = createMockElement("input", { type: "text" }, {
      value: "teh",
      selectionStart: 3,
      selectionEnd: 3,
      setSelectionRange(s, e) {
        this.selectionStart = s;
        this.selectionEnd = e;
      }
    });

    // Simulate atomic increment on top of existing store count (5 -> 6, NOT overwritten by 1)
    orch.handleKeyDown({ key: " ", target: inputEl, preventDefault() {} });
    assert.equal(inputEl.value, "the");
    assert.equal(store.stats.corrections, 6);
    assert.equal(store.stats.undos, 1);

    // Enter must NOT autocorrect (deferred per R&D-SPEC-03)
    const enterEl = createMockElement("input", { type: "text" }, { value: "teh", selectionStart: 3, selectionEnd: 3 });
    orch.handleKeyDown({ key: "Enter", target: enterEl, preventDefault() {} });
    assert.equal(enterEl.value, "teh");

    // Pause current site via disabledHosts -> edits ignored
    store.disabledHosts = ["docs.example.com"];
    for (const fn of changeListeners) fn({ disabledHosts: { newValue: ["docs.example.com"] } }, "local");
    const pausedEl = createMockElement("input", { type: "text" }, { value: "teh", selectionStart: 3, selectionEnd: 3 });
    orch.handleKeyDown({ key: " ", target: pausedEl, preventDefault() {} });
    assert.equal(pausedEl.value, "teh", "Paused host must skip Spacebar autocorrect");
    assert.equal(sets.length, 1);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.location = prevLocation;
  }
});

test("Lazy Boot & Manifest: 0 fetches when disabledHosts matches host, wakes when unpaused, GET_HOST top-frame only, manifest invariants", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "src", "targets", "manifest.base.json"), "utf8"));
  assert.deepEqual(manifest.permissions, ["storage"], "Manifest must keep zero host/tab permissions");
  assert.equal(manifest.content_scripts[0].all_frames, true, "all_frames must be enabled for iframe editors");
  const jsList = manifest.content_scripts[0].js;
  assert.ok(jsList.indexOf("content/dom/token_utils.js") >= 0);
  assert.ok(jsList.indexOf("content/dom/token_utils.js") < jsList.indexOf("content/dom/exclusions.js"));
  assert.ok(jsList.indexOf("content/dom/token_utils.js") < jsList.indexOf("content/dom/input_handler.js"));
  assert.ok(jsList.indexOf("content/dom/token_utils.js") < jsList.indexOf("content/dom/content_editable.js"));

  // Helper to boot content_script.js inside isolated VM
  function bootContentScriptInVm({ hostname, isTopFrame, disabledHosts }) {
    let fetchCalls = 0;
    const messageListeners = [];
    const storageChangeListeners = [];
    const store = { enabled: true, disabledHosts };

    const activeEl = createMockElement("div", { contenteditable: "plaintext-only" }, { isContentEditable: true });
    const fakeWin = {
      location: { hostname }
    };
    fakeWin.top = isTopFrame ? fakeWin : { otherTop: true };

    const sandbox = {
      window: fakeWin,
      location: fakeWin.location,
      chrome: {
        runtime: {
          getURL: (p) => `chrome-extension://test/${p}`,
          onMessage: { addListener: (fn) => messageListeners.push(fn) }
        },
        storage: {
          local: {
            get(keys, cb) {
              const res = {};
              for (const k of Array.isArray(keys) ? keys : [keys]) res[k] = store[k];
              cb(res);
            }
          },
          onChanged: { addListener: (fn) => storageChangeListeners.push(fn) }
        }
      },
      document: {
        activeElement: activeEl,
        addEventListener() {}
      },
      fetch: async () => {
        fetchCalls++;
        return { ok: false, status: 500 };
      },
      console: { log() {}, warn() {} },
      globalThis: null,
      setTimeout,
      clearTimeout
    };
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src", "shared", "content", "dom", "token_utils.js"), "utf8"), ctx);
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src", "shared", "content", "content_script.js"), "utf8"), ctx);

    return {
      getFetchCalls: () => fetchCalls,
      messageListeners,
      storageChangeListeners,
      store
    };
  }

  // 1. Paused host: 0 fetches on boot, wakes when removed from disabledHosts
  const topBoot = bootContentScriptInVm({
    hostname: "paused.example.com",
    isTopFrame: true,
    disabledHosts: ["paused.example.com"]
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(topBoot.getFetchCalls(), 0, "Paused host must allocate 0 MB binary index");

  // Top frame responds to GET_HOST
  let hostReply = null;
  topBoot.messageListeners[0]({ type: "GET_HOST" }, {}, (r) => { hostReply = r; });
  assert.equal(hostReply?.host, "paused.example.com");

  // Unpause triggers lazy fetch
  topBoot.store.disabledHosts = [];
  for (const fn of topBoot.storageChangeListeners) fn({ disabledHosts: { newValue: [] } }, "local");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(topBoot.getFetchCalls(), 1, "Unpausing host must wake lazy init cleanly");

  // 2. Subframe (window !== window.top) must NOT answer GET_HOST
  const iframeBoot = bootContentScriptInVm({
    hostname: "ads-iframe.thirdparty.net",
    isTopFrame: false,
    disabledHosts: []
  });
  let iframeReply = "UNSET";
  iframeBoot.messageListeners[0]({ type: "GET_HOST" }, {}, (r) => { iframeReply = r; });
  assert.equal(iframeReply, "UNSET", "Subframe must not intercept top-frame GET_HOST");
});

test("Popup UI: zero-permission GET_HOST lookup, disabledHosts toggle, system page fallback & live stats", () => {
  const popupHtml = fs.readFileSync(path.join(ROOT, "src", "shared", "popup", "popup.html"), "utf8");
  const popupJs = fs.readFileSync(path.join(ROOT, "src", "shared", "popup", "popup.js"), "utf8");

  for (const requiredId of ["status-indicator", "status-text", "toggle-site-paused", "site-host-label", "stat-corrections", "stat-undos"]) {
    assert.ok(popupHtml.includes(`id="${requiredId}"`), `popup.html missing #${requiredId}`);
  }

  function runPopup({ hostReply, runtimeError, initialDisabled = [] }) {
    const store = {
      enabled: true,
      stats: { corrections: 12, undos: 3 },
      whitelist: [],
      disabledHosts: initialDisabled
    };
    const elements = new Map();
    const docListeners = {};
    const storageChangeListeners = [];

    function makeEl(id, extra = {}) {
      const listeners = {};
      const classes = new Set();
      return {
        id,
        checked: false,
        disabled: false,
        value: "",
        textContent: "",
        innerHTML: "",
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          contains: (c) => classes.has(c)
        },
        addEventListener(type, fn) {
          listeners[type] = fn;
        },
        trigger(type) {
          if (listeners[type]) listeners[type]();
        },
        ...extra
      };
    }

    for (const id of [
      "toggle-enabled", "toggle-site-paused", "site-host-label",
      "stat-corrections", "stat-undos", "whitelist-input",
      "add-whitelist-btn", "whitelist-list", "status-indicator", "status-text"
    ]) {
      elements.set(id, makeEl(id));
    }

    const fakeChrome = {
      runtime: { lastError: null },
      tabs: {
        query(_q, cb) { cb([{ id: 99 }]); },
        sendMessage(_tabId, msg, cb) {
          assert.equal(msg.type, "GET_HOST");
          fakeChrome.runtime.lastError = runtimeError || null;
          cb(hostReply);
          fakeChrome.runtime.lastError = null;
        }
      },
      storage: {
        local: {
          get(keys, cb) {
            const out = {};
            for (const k of keys) out[k] = store[k];
            cb(out);
          },
          set(patch, cb) {
            Object.assign(store, patch);
            const changes = {};
            for (const [k, v] of Object.entries(patch)) changes[k] = { newValue: v };
            for (const fn of storageChangeListeners) fn(changes, "local");
            if (cb) cb();
          }
        },
        onChanged: {
          addListener(fn) { storageChangeListeners.push(fn); }
        }
      }
    };

    const sandbox = {
      chrome: fakeChrome,
      document: {
        getElementById: (id) => {
          if (!elements.has(id)) elements.set(id, makeEl(id));
          return elements.get(id);
        },
        createElement: () => makeEl("dynamic"),
        addEventListener: (t, fn) => { docListeners[t] = fn; }
      },
      console,
      setTimeout
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(popupJs, ctx);
    docListeners.DOMContentLoaded();

    return { elements, store, storageChangeListeners };
  }

  // Normal tab: toggle pause -> Paused on example.com, stats sync live
  const normal = runPopup({ hostReply: { host: "example.com" } });
  assert.equal(normal.elements.get("site-host-label").textContent, "example.com");
  assert.equal(normal.elements.get("toggle-site-paused").disabled, false);
  assert.equal(normal.elements.get("status-text").textContent, "Active on this page");

  normal.elements.get("toggle-site-paused").checked = true;
  normal.elements.get("toggle-site-paused").trigger("change");
  assert.deepEqual(Array.from(normal.store.disabledHosts), ["example.com"]);
  assert.equal(normal.elements.get("status-text").textContent, "Paused on example.com");
  assert.equal(normal.elements.get("status-indicator").classList.contains("paused"), true);

  for (const fn of normal.storageChangeListeners) {
    fn({ stats: { newValue: { corrections: 19, undos: 4 } } }, "local");
  }
  assert.equal(normal.elements.get("stat-corrections").textContent, 19);
  assert.equal(normal.elements.get("stat-undos").textContent, 4);

  // Restricted/system page (chrome://settings): lastError disables toggle cleanly
  const restricted = runPopup({ hostReply: undefined, runtimeError: { message: "Could not establish connection" } });
  assert.equal(restricted.elements.get("site-host-label").textContent, "Unavailable on system pages");
  assert.equal(restricted.elements.get("toggle-site-paused").disabled, true);
});
