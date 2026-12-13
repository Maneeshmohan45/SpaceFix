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
const PG_DIR = path.join(ROOT, "src", "shared", "playground");

test("Phase 4 CSP & Markup Compliance: zero inline scripts, srcdoc, inline event handlers, and all zones present", () => {
  const htmlFiles = [
    path.join(PG_DIR, "playground.html"),
    path.join(PG_DIR, "iframe_box.html"),
    path.join(ROOT, "src", "shared", "popup", "popup.html")
  ];

  for (const file of htmlFiles) {
    const html = fs.readFileSync(file, "utf8");
    // No inline <script> blocks (every <script must have src= and empty body)
    const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length > 0, `${path.basename(file)} must load external scripts`);
    for (const [, attrs, body] of scriptMatches) {
      assert.match(attrs, /\bsrc=["'][^"']+["']/i, `${path.basename(file)} <script> must have external src`);
      assert.equal(body.trim(), "", `${path.basename(file)} must have zero inline script body`);
    }
    assert.equal(/\ssrcdoc\s*=/i.test(html), false, `${path.basename(file)} must not use iframe srcdoc`);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${path.basename(file)} must have zero inline on* handlers`);
  }

  for (const jsFile of ["playground.js", "iframe_box.js"]) {
    const code = fs.readFileSync(path.join(PG_DIR, jsFile), "utf8");
    assert.equal(/\beval\s*\(/.test(code), false, `${jsFile} must not call eval`);
    assert.equal(/\bnew\s+Function\s*\(/.test(code), false, `${jsFile} must not use new Function`);
  }

  // Root test_playground.html retired
  assert.equal(fs.existsSync(path.join(ROOT, "test_playground.html")), false, "Root test_playground.html must be retired");

  // Required zones in playground.html (Section 2 ContentEditable removed per UX Polish)
  const pgHtml = fs.readFileSync(path.join(PG_DIR, "playground.html"), "utf8");
  for (const removedId of ["zone-ce-true", "zone-ce-plain", "zone-ce-split"]) {
    assert.equal(pgHtml.includes(`id="${removedId}"`), false, `Section 2 #${removedId} must be removed`);
  }
  assert.ok(pgHtml.includes("<code>dont</code>"), "Checklist must use dont instead of lets");
  assert.equal(pgHtml.includes("<code>lets</code>"), false, "Valid word lets must not appear as typo prompt");
  for (const id of [
    "zone-input", "zone-textarea",
    "zone-shadow-host", "zone-iframe",
    "zone-excl-password", "zone-excl-readonly", "zone-excl-numeric", "zone-excl-otp", "zone-excl-spellcheck",
    "pg-stat-fixes", "pg-stat-undos", "pg-stat-whitelist", "pg-last-action",
    "pg-checklist", "pg-whitelist-input", "pg-add-whitelist-btn", "pg-whitelist-tags", "pg-undo-counts-list"
  ]) {
    assert.ok(pgHtml.includes(`id="${id}"`), `playground.html missing #${id}`);
  }
});

test("Phase 4 Extension Protocol Guards: skip auto-boot on chrome/moz-extension & return empty GET_HOST", async () => {
  for (const proto of ["chrome-extension:", "moz-extension:"]) {
    let fetchCalls = 0;
    const docListeners = [];
    const msgListeners = [];
    const store = { enabled: true, disabledHosts: [] };

    const sandbox = {
      location: { protocol: proto, hostname: "abcdefghijklmnopqrstuvwxyzabcdef" },
      window: null,
      chrome: {
        runtime: {
          getURL: (p) => `${proto}//abcdefghijklmnopqrstuvwxyzabcdef/${p}`,
          onMessage: { addListener: (fn) => msgListeners.push(fn) }
        },
        storage: {
          local: {
            get(keys, cb) {
              const out = {};
              for (const k of keys) out[k] = store[k];
              cb(out);
            }
          },
          onChanged: { addListener() {} }
        }
      },
      document: {
        activeElement: { tagName: "INPUT" },
        addEventListener: (t) => docListeners.push(t)
      },
      fetch: async () => {
        fetchCalls++;
        return { ok: false, status: 500 };
      },
      console: { log() {}, warn() {} },
      globalThis: null
    };
    sandbox.window = sandbox;
    sandbox.window.top = sandbox;
    sandbox.globalThis = sandbox;

    const ctx = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src", "shared", "content", "content_script.js"), "utf8"), ctx);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(fetchCalls, 0, `${proto} must skip content_script auto-boot`);
    assert.deepEqual(docListeners, [], `${proto} must not register duplicate auto-boot DOM listeners`);

    let reply = null;
    msgListeners[0]({ type: "GET_HOST" }, {}, (r) => { reply = r; });
    assert.equal(reply?.host, "", `${proto} GET_HOST must return empty host so Popup hides Pause toggle`);
  }
});

test("Phase 4 Isolated Stats & Telemetry: skipStatsPersistence keeps Popup stats untouched while syncing Teach whitelist/undoCounts", () => {
  const prevChrome = globalThis.chrome;
  const prevLocation = globalThis.location;

  try {
    const store = {
      enabled: true,
      whitelist: [],
      undoCounts: {},
      stats: { corrections: 7, undos: 2 }
    };
    const chromeMock = {
      storage: {
        local: {
          get(keys, cb) {
            const out = {};
            for (const k of keys) out[k] = store[k];
            cb(out);
          },
          set(patch, cb) {
            Object.assign(store, patch);
            if (cb) cb();
          }
        },
        onChanged: { addListener() {} }
      }
    };
    globalThis.chrome = chromeMock;
    globalThis.location = { protocol: "chrome-extension:", hostname: "testid" };

    const telemetryEvents = [];
    const orch = new ContentScriptOrchestrator({
      skipStatsPersistence: true,
      onTelemetry: (e) => telemetryEvents.push(e)
    });
    assert.equal(orch.currentHost, "", "Extension protocol must produce empty currentHost");

    orch.dict = { has: (w) => w === "the", getFrequency: () => 500000, restoreCase: (_o, w) => w };
    orch.sym = { lookup: (w) => (w === "teh" ? [{ word: "the", distance: 1, frequency: 500000 }] : []) };
    orch.ranker = new CandidateRanker();
    orch.inputHandler = new StandardInputHandler();
    orch.exclusions = new ExclusionsGuard();
    orch.undoManager = new UndoManager();
    orch.isInitialized = true;

    const inputEl = {
      tagName: "INPUT",
      nodeType: 1,
      value: "teh",
      selectionStart: 3,
      selectionEnd: 3,
      getAttribute: (a) => (a === "type" ? "text" : null),
      setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
      dispatchEvent() { return true; }
    };

    // Fix + Undo in Playground
    orch.handleKeyDown({ key: " ", target: inputEl, preventDefault() {} });
    assert.equal(inputEl.value, "the");
    orch.handleKeyDown({ key: "Backspace", target: inputEl, preventDefault() {} });
    assert.equal(inputEl.value, "teh");

    // Global Popup stats untouched, while undoCounts IS updated
    assert.deepEqual(store.stats, { corrections: 7, undos: 2 });
    assert.equal(store.undoCounts.teh, 1);

    // Excluded field triggers exclusion telemetry without changing store
    const passEl = {
      tagName: "INPUT",
      nodeType: 1,
      value: "teh",
      selectionStart: 3,
      selectionEnd: 3,
      getAttribute: (a) => (a === "type" ? "password" : null)
    };
    orch.handleKeyDown({ key: " ", target: passEl, preventDefault() {} });
    assert.equal(passEl.value, "teh");

    assert.ok(telemetryEvents.some((e) => e.type === "fix" && e.originalWord === "teh" && e.replacedWord === "the"));
    assert.ok(telemetryEvents.some((e) => e.type === "undo" && e.originalWord === "teh"));
    assert.ok(telemetryEvents.some((e) => e.type === "autoWhitelistProgress" && e.word === "teh" && e.count === 1 && !e.promoted));
    assert.ok(telemetryEvents.some((e) => e.type === "excluded" && e.reason === "element"));
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.location = prevLocation;
  }
});

test("Phase 4 Popup Launcher & Playground UI: opens playground tab, creates Shadow DOM input, ticks checklist & syncs Teach whitelist", async () => {
  // 1. Verify popup launcher button & zero extra permissions
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "src", "targets", "manifest.base.json"), "utf8"));
  assert.deepEqual(manifest.permissions, ["storage"]);

  const popupJs = fs.readFileSync(path.join(ROOT, "src", "shared", "popup", "popup.js"), "utf8");
  const createdTabs = [];
  const popupElements = new Map();
  let popupDomReady = null;
  function makeMockEl(id) {
    const listeners = {};
    return {
      id,
      checked: false,
      disabled: false,
      value: "",
      _text: "",
      get textContent() { return this._text; },
      set textContent(v) {
        this._text = String(v);
        if (this._text === "") this.childNodes = [];
      },
      innerHTML: "",
      childNodes: [],
      attributes: {},
      classList: { add() {}, remove() {}, contains: () => false },
      setAttribute(k, v) { this.attributes[k] = v; },
      appendChild(c) { this.childNodes.push(c); },
      addEventListener(t, fn) { listeners[t] = fn; },
      trigger(t) { if (listeners[t]) listeners[t](); }
    };
  }
  const popupSandbox = {
    chrome: {
      runtime: { lastError: null, getURL: (p) => `chrome-extension://ext1/${p}` },
      tabs: {
        query(_q, cb) { cb([{ id: 1 }]); },
        sendMessage(_id, _m, cb) { cb({ host: "" }); },
        create(opts) { createdTabs.push(opts.url); }
      },
      storage: {
        local: { get(_k, cb) { cb({ enabled: true, stats: {}, whitelist: [], disabledHosts: [] }); } },
        onChanged: { addListener() {} }
      }
    },
    document: {
      getElementById: (id) => {
        if (!popupElements.has(id)) popupElements.set(id, makeMockEl(id));
        return popupElements.get(id);
      },
      createElement: (tag) => makeMockEl(tag),
      addEventListener: (t, fn) => { if (t === "DOMContentLoaded") popupDomReady = fn; }
    },
    console
  };
  vm.runInContext(popupJs, vm.createContext(popupSandbox));
  popupDomReady();
  popupElements.get("open-playground-btn").trigger("click");
  assert.deepEqual(createdTabs, ["chrome-extension://ext1/playground/playground.html"]);

  // 2. Verify playground.js telemetry, Shadow DOM creation, checklist auto-tick, and Teach whitelist RMW
  const playgroundJs = fs.readFileSync(path.join(PG_DIR, "playground.js"), "utf8");
  const pgElements = new Map();
  const checklistItems = new Map();
  for (const k of ["core_fix", "possessive_or_d2", "backspace_undo", "auto_whitelist", "rich_surface", "exclusion_guard"]) {
    const icon = makeMockEl("icon");
    const li = makeMockEl(k);
    const classes = new Set();
    li.classList = { add: (c) => classes.add(c), contains: (c) => classes.has(c) };
    li.querySelector = (sel) => (sel === ".pg-check-icon" ? icon : null);
    checklistItems.set(k, { li, icon });
  }

  let pgDomReady = null;
  const storageChangeListeners = [];
  const store = { whitelist: [], undoCounts: {} };
  const shadowChildren = [];

  const shadowHost = makeMockEl("zone-shadow-host");
  shadowHost.attachShadow = () => ({
    appendChild(child) { shadowChildren.push(child); }
  });
  pgElements.set("zone-shadow-host", shadowHost);

  const checklistRoot = makeMockEl("pg-checklist");
  checklistRoot.querySelector = (sel) => {
    const m = /\[data-check="([^"]+)"\]/.exec(sel);
    return m && checklistItems.get(m[1]) ? checklistItems.get(m[1]).li : null;
  };
  pgElements.set("pg-checklist", checklistRoot);

  const messageListeners = [];
  const fakeIframeWindow = { fakeIframe: true };
  pgElements.set("zone-iframe", { ...makeMockEl("zone-iframe"), contentWindow: fakeIframeWindow });

  const pgSandbox = {
    SpaceFix: {
      BinaryIndex: { parseBinaryIndex: () => ({ mock: true }) },
      ContentScriptOrchestrator: class MockOrch {
        constructor(opts) { this.opts = opts; }
        initialize() { return true; }
        attachListeners() {}
      }
    },
    chrome: {
      runtime: { getURL: (p) => `chrome-extension://ext1/${p}` },
      storage: {
        local: {
          get(keys, cb) {
            const out = {};
            for (const k of keys) out[k] = store[k];
            cb(out);
          },
          set(patch, cb) {
            const changes = {};
            for (const [k, v] of Object.entries(patch)) {
              store[k] = v;
              changes[k] = { newValue: v };
            }
            for (const fn of storageChangeListeners) fn(changes, "local");
            if (cb) cb();
          }
        },
        onChanged: { addListener: (fn) => storageChangeListeners.push(fn) }
      }
    },
    fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }),
    document: {
      getElementById: (id) => {
        if (!pgElements.has(id)) pgElements.set(id, makeMockEl(id));
        return pgElements.get(id);
      },
      createElement: (tag) => makeMockEl(tag),
      addEventListener: (t, fn) => { if (t === "DOMContentLoaded") pgDomReady = fn; },
      activeElement: null
    },
    window: { location: { origin: "chrome-extension://ext1" }, addEventListener: (t, fn) => { if (t === "message") messageListeners.push(fn); } },
    console
  };
  pgSandbox.globalThis = pgSandbox;

  const pgCtx = vm.createContext(pgSandbox);
  vm.runInContext(playgroundJs, pgCtx);
  const pgResult = await pgCtx.initPlayground();

  assert.ok(pgResult.orchestrator, "Playground must initialize single orchestrator");
  assert.ok(shadowChildren.some((c) => c.id === "shadow-input"), "Shadow DOM must create #shadow-input");

  // Simulate Quick-Teach curly apostrophe add
  pgElements.get("pg-whitelist-input").value = "Let\u2019s";
  pgElements.get("pg-add-whitelist-btn").trigger("click");
  assert.deepEqual(Array.from(store.whitelist), ["let's"]);
  assert.equal(pgElements.get("pg-stat-whitelist").textContent, "1");

  // Pending 2-Undo Learning (1/2) chips must include clickable × delete button clearing undoCounts
  pgSandbox.chrome.storage.local.set({ undoCounts: { typoword: 1, keepword: 1 } });
  const pendingContainer = pgElements.get("pg-undo-counts-list");
  assert.equal(pendingContainer.childNodes.length, 2);
  const typoBadge = pendingContainer.childNodes.find((b) => b.textContent.startsWith("typoword"));
  assert.ok(typoBadge && typoBadge.childNodes[0], "Pending 1/2 badge must have clickable × delete button");
  typoBadge.childNodes[0].trigger("click");
  assert.equal(Object.hasOwn(store.undoCounts, "typoword"), false, "Clicking × must delete pending word from undoCounts");
  assert.equal(store.undoCounts.keepword, 1, "Other pending words must remain intact");
  assert.equal(pendingContainer.childNodes.length, 1);

  // Simulate telemetry ticking checklist (Shadow Input / Iframe covers rich_surface)
  pgSandbox.document.activeElement = shadowHost;
  pgResult.handleTelemetry({ type: "fix", originalWord: "friemd's", replacedWord: "friend's", surface: "input" });
  pgSandbox.document.activeElement = null;
  pgResult.handleTelemetry({ type: "undo", originalWord: "teh", replacedWord: "the" });
  pgResult.handleTelemetry({ type: "autoWhitelistProgress", word: "customw", count: 2, promoted: true });
  pgResult.handleTelemetry({ type: "excluded", reason: "element" });

  assert.equal(pgElements.get("pg-stat-fixes").textContent, "1");
  assert.equal(pgElements.get("pg-stat-undos").textContent, "1");
  for (const key of ["core_fix", "possessive_or_d2", "backspace_undo", "auto_whitelist", "rich_surface", "exclusion_guard"]) {
    assert.equal(checklistItems.get(key).icon.textContent, "✓", `Checklist item ${key} must auto-tick`);
  }

  // Cross-frame postMessage from child iframe_box increments session telemetry & ticks rich_surface without touching stats
  messageListeners[0]({
    origin: "chrome-extension://ext1",
    source: fakeIframeWindow,
    data: { source: "spacefix-iframe-telemetry", payload: { type: "fix", originalWord: "teh", replacedWord: "the" } }
  });
  assert.equal(pgElements.get("pg-stat-fixes").textContent, "2");
});

test("Phase 4 Dist Parity: all chrome, edge, and firefox playground files match src/shared/playground", () => {
  const expectedFiles = ["playground.html", "playground.css", "playground.js", "iframe_box.html", "iframe_box.css", "iframe_box.js"];
  for (const target of ["chrome", "edge", "firefox"]) {
    for (const file of expectedFiles) {
      const srcBuf = fs.readFileSync(path.join(PG_DIR, file));
      const dstPath = path.join(ROOT, "dist", target, "playground", file);
      assert.ok(fs.existsSync(dstPath), `Missing ${dstPath}`);
      assert.equal(Buffer.compare(srcBuf, fs.readFileSync(dstPath)), 0, `dist/${target}/playground/${file} out of sync`);
    }
  }
});
