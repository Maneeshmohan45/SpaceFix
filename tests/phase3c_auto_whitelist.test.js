import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { ContentScriptOrchestrator } from "../src/shared/content/content_script.js";
import { StandardInputHandler } from "../src/shared/content/dom/input_handler.js";
import { ExclusionsGuard } from "../src/shared/content/dom/exclusions.js";
import { UndoManager } from "../src/shared/content/undo_manager.js";
import { CandidateRanker } from "../src/shared/content/engine/ranking.js";

const ROOT = path.resolve(import.meta.dirname, "..");

function createChromeStore(initial = {}) {
  const store = {
    enabled: true,
    disabledHosts: [],
    whitelist: [],
    undoCounts: {},
    stats: { corrections: 0, undos: 0 },
    ...initial
  };
  const changeListeners = [];
  const chromeMock = {
    runtime: { lastError: null },
    tabs: {
      query(_q, cb) { cb([{ id: 1 }]); },
      sendMessage(_id, _msg, cb) { cb({ host: "example.com" }); }
    },
    storage: {
      local: {
        get(keys, cb) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) out[k] = store[k];
          cb(out);
        },
        set(patch, cb) {
          const changes = {};
          for (const [k, v] of Object.entries(patch)) {
            store[k] = v;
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
  return { store, chromeMock, changeListeners };
}

function makeOrchestrator() {
  const orch = new ContentScriptOrchestrator();
  orch.dict = {
    has: (w) => w === "the",
    getFrequency: () => 500000,
    restoreCase: (_orig, w) => w
  };
  orch.sym = {
    lookup: (w) => (w === "teh" ? [{ word: "the", distance: 1, frequency: 500000 }] : [])
  };
  orch.ranker = new CandidateRanker();
  orch.inputHandler = new StandardInputHandler();
  orch.exclusions = new ExclusionsGuard();
  orch.undoManager = new UndoManager();
  orch.isInitialized = true;
  return orch;
}

test("R&D-SPEC-04: 1st undo records count=1, 2nd cross-tab undo promotes to whitelist, deletes undoCounts key & syncs sibling tabs", () => {
  const prevChrome = globalThis.chrome;
  const prevLocation = globalThis.location;

  try {
    const { store, chromeMock } = createChromeStore();
    globalThis.chrome = chromeMock;
    globalThis.location = { hostname: "app.example.com" };

    const tab1 = makeOrchestrator();
    const tab2 = makeOrchestrator();

    const input1 = {
      tagName: "INPUT",
      nodeType: 1,
      value: "teh",
      selectionStart: 3,
      selectionEnd: 3,
      getAttribute: (a) => (a === "type" ? "text" : null),
      setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
      dispatchEvent() { return true; }
    };

    // 1st correction + Backspace undo in Tab 1
    tab1.handleKeyDown({ key: " ", target: input1, preventDefault() {} });
    assert.equal(input1.value, "the");
    tab1.handleKeyDown({ key: "Backspace", target: input1, preventDefault() {} });
    assert.equal(input1.value, "teh");
    assert.equal(tab1.sessionRejections.has("teh"), true);
    assert.equal(store.undoCounts.teh, 1);
    assert.deepEqual(store.whitelist, []);

    // 2nd correction + Backspace undo in Tab 2 -> promotes "teh" -> deletes undoCounts.teh -> syncs Tab 1
    const input2 = { ...input1, value: "teh", selectionStart: 3, selectionEnd: 3 };
    tab2.handleKeyDown({ key: " ", target: input2, preventDefault() {} });
    assert.equal(input2.value, "the");
    tab2.handleKeyDown({ key: "Backspace", target: input2, preventDefault() {} });
    assert.equal(input2.value, "teh");

    assert.deepEqual(store.whitelist, ["teh"]);
    assert.equal(Object.hasOwn(store.undoCounts, "teh"), false);
    assert.equal(tab2.whitelist.has("teh"), true);
    assert.equal(tab1.whitelist.has("teh"), true);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.location = prevLocation;
  }
});

test("R&D-SPEC-04: MAX_UNDO_COUNT_KEYS=200 cap eviction & prototype/corrupt storage safety", () => {
  const prevChrome = globalThis.chrome;
  const prevLocation = globalThis.location;

  try {
    const initialCounts = {};
    for (let i = 1; i <= 200; i++) {
      initialCounts[`word${i}`] = 1;
    }
    initialCounts.corruptNaN = NaN;
    initialCounts.corruptNeg = -5;
    initialCounts.corruptStr = "bad";

    const { store, chromeMock } = createChromeStore({ undoCounts: initialCounts });
    globalThis.chrome = chromeMock;
    globalThis.location = { hostname: "example.com" };

    const orch = makeOrchestrator();
    orch._recordPersistentUndo("newword");
    assert.equal(Object.keys(store.undoCounts).length, 200);
    assert.equal(store.undoCounts.newword, 1);
    assert.equal(Object.hasOwn(store.undoCounts, "word1"), false, "Oldest count=1 key must be evicted");

    // Prototype keys & short keys must never throw or pollute
    assert.doesNotThrow(() => {
      orch._recordPersistentUndo("constructor");
      orch._recordPersistentUndo("toString");
      orch._recordPersistentUndo("__proto__");
      orch._recordPersistentUndo("a");
    });
    assert.equal(Object.hasOwn(store.undoCounts, "__proto__"), false);
    assert.equal(Object.hasOwn(store.undoCounts, "a"), false);
    assert.equal(store.undoCounts.constructor, 1);
    assert.equal(store.undoCounts.tostring, 1);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.location = prevLocation;
  }
});

test("R&D-SPEC-04: curly apostrophe normalization, manual popup removal reset & live popup sync", () => {
  const prevChrome = globalThis.chrome;
  const prevLocation = globalThis.location;

  try {
    const { store, chromeMock } = createChromeStore();
    globalThis.chrome = chromeMock;
    globalThis.location = { hostname: "example.com" };

    // 1. Curly apostrophe promotion
    const orch = makeOrchestrator();
    orch._recordPersistentUndo("friemd\u2019s");
    assert.equal(store.undoCounts["friemd's"], 1);
    orch._recordPersistentUndo("friemd's");
    assert.deepEqual(store.whitelist, ["friemd's"]);
    assert.equal(Object.hasOwn(store.undoCounts, "friemd's"), false);

    // 2. Run popup.js in VM sharing the same chromeMock store
    const popupJs = fs.readFileSync(path.join(ROOT, "src", "shared", "popup", "popup.js"), "utf8");
    const elements = new Map();
    const docListeners = {};
    const renderedTags = [];

    function makeEl(id) {
      const listeners = {};
      return {
        id,
        checked: false,
        disabled: false,
        value: "",
        textContent: "",
        innerHTML: "",
        childNodes: [],
        classList: { add() {}, remove() {}, contains: () => false },
        appendChild(child) {
          this.childNodes.push(child);
          if (id === "whitelist-tags") renderedTags.push(child);
        },
        addEventListener(type, fn) { listeners[type] = fn; },
        trigger(type) { if (listeners[type]) listeners[type](); }
      };
    }

    const sandbox = {
      chrome: chromeMock,
      document: {
        getElementById: (id) => {
          if (!elements.has(id)) elements.set(id, makeEl(id));
          return elements.get(id);
        },
        createElement: (tag) => makeEl(tag),
        addEventListener: (t, fn) => { docListeners[t] = fn; }
      },
      console,
      setTimeout
    };
    vm.runInContext(popupJs, vm.createContext(sandbox));
    docListeners.DOMContentLoaded();

    // Add curly-apostrophe word in popup -> normalized to "let's"
    elements.get("whitelist-input").value = "Let\u2019s";
    elements.get("add-whitelist-btn").trigger("click");
    assert.deepEqual(Array.from(store.whitelist), ["friemd's", "let's"]);

    // Auto-promotion while popup is open live-renders #whitelist-tags
    renderedTags.length = 0;
    orch._recordPersistentUndo("customword");
    orch._recordPersistentUndo("customword");
    assert.ok(renderedTags.some((el) => el.textContent === "customword"), "Popup must live-render auto-promoted word");

    // Remove "customword" via popup UI click -> next undo starts fresh at count=1 (not immediate re-promote)
    const customTag = renderedTags.find((el) => el.textContent === "customword");
    assert.ok(customTag);
    const removeBtn = customTag.childNodes[0];
    assert.ok(removeBtn, "Tag must include clickable remove button");
    removeBtn.trigger("click");
    assert.deepEqual(Array.from(store.whitelist), ["friemd's", "let's"]);
    assert.equal(Object.hasOwn(store.undoCounts, "customword"), false);

    // Clear tab sessionRejections as in a new session/reload & undo once -> count=1, NOT immediately re-promoted
    orch.whitelist.delete("customword");
    orch._recordPersistentUndo("customword");
    assert.equal(store.undoCounts.customword, 1);
    assert.equal(store.whitelist.includes("customword"), false);

    // Also verify manual add + remove resets pre-existing count=1 counter cleanly
    orch._recordPersistentUndo("manualword");
    assert.equal(store.undoCounts.manualword, 1);
    elements.get("whitelist-input").value = "ManualWord";
    elements.get("add-whitelist-btn").trigger("click");
    const manualTag = renderedTags.find((el) => el.textContent === "manualword");
    assert.ok(manualTag);
    manualTag.childNodes[0].trigger("click");
    assert.equal(Object.hasOwn(store.undoCounts, "manualword"), false);
    orch._recordPersistentUndo("manualword");
    assert.equal(store.undoCounts.manualword, 1);
    assert.equal(store.whitelist.includes("manualword"), false);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.location = prevLocation;
  }
});
