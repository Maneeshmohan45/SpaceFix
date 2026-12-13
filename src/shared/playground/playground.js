/**
 * SpaceFix Phase 4 - "Test & Teach SpaceFix" Playground Controller
 * Strict MV3/AMO CSP compliant (zero inline scripts/handlers, external scripts only).
 * Isolates Playground practice fixes/undos from global Popup `stats`, while syncing
 * Personal Whitelist (`whitelist`) and 2-Undo Auto-Whitelist (`undoCounts`) live.
 */

function normalizePlaygroundToken(word) {
  return String(word || "").trim().replace(/[\u2018\u2019]/g, "'").toLowerCase();
}

function createShadowZoneInput(hostEl) {
  if (!hostEl || typeof hostEl.attachShadow !== "function" || typeof document === "undefined") {
    return null;
  }
  const shadow = hostEl.shadowRoot || hostEl.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = [
    "input { width: 100%; box-sizing: border-box; background: #0f172a;",
    "border: 1px solid #334155; color: #f8fafc; padding: 9px 11px;",
    "border-radius: 6px; font-size: 0.9rem; font-family: inherit; outline: none; }",
    "input:focus { border-color: #38bdf8; }"
  ].join(" ");

  const input = document.createElement("input");
  input.type = "text";
  input.id = "shadow-input";
  input.placeholder = "Type a typo + Space (e.g. teh, Tommorow)";
  input.setAttribute("autocomplete", "off");

  shadow.appendChild(style);
  shadow.appendChild(input);
  return input;
}

async function initPlayground() {
  const statusEl = document.getElementById("pg-engine-status");
  const fixesEl = document.getElementById("pg-stat-fixes");
  const undosEl = document.getElementById("pg-stat-undos");
  const whitelistCountEl = document.getElementById("pg-stat-whitelist");
  const lastActionEl = document.getElementById("pg-last-action");
  const eventLogEl = document.getElementById("pg-event-log");
  const checklistEl = document.getElementById("pg-checklist");
  const whitelistInput = document.getElementById("pg-whitelist-input");
  const addWhitelistBtn = document.getElementById("pg-add-whitelist-btn");
  const whitelistTagsEl = document.getElementById("pg-whitelist-tags");
  const undoCountsListEl = document.getElementById("pg-undo-counts-list");
  const shadowHostEl = document.getElementById("zone-shadow-host");
  const iframeEl = document.getElementById("zone-iframe");

  createShadowZoneInput(shadowHostEl);

  let sessionFixes = 0;
  let sessionUndos = 0;
  let currentWhitelist = [];
  let currentUndoCounts = {};

  function markChecklist(key) {
    if (!checklistEl || typeof checklistEl.querySelector !== "function") return;
    const item = checklistEl.querySelector(`[data-check="${key}"]`);
    if (!item) return;
    item.classList.add("done");
    const icon = item.querySelector(".pg-check-icon");
    if (icon) icon.textContent = "✓";
  }

  function pushEventLog(message) {
    if (!lastActionEl) return;
    lastActionEl.textContent = message;
    if (!eventLogEl) return;
    const li = document.createElement("li");
    li.textContent = message;
    if (typeof eventLogEl.prepend === "function") {
      eventLogEl.prepend(li);
    } else {
      eventLogEl.appendChild(li);
    }
    const items = eventLogEl.children || eventLogEl.childNodes || [];
    while (items.length > 12 && typeof eventLogEl.removeChild === "function") {
      eventLogEl.removeChild(items[items.length - 1]);
    }
  }

  function handleTelemetry(payload) {
    if (!payload || typeof payload !== "object") return;
    const inShadow = Boolean(shadowHostEl && typeof document !== "undefined" && document.activeElement === shadowHostEl);

    if (payload.type === "fix") {
      sessionFixes++;
      if (fixesEl) fixesEl.textContent = String(sessionFixes);
      markChecklist("core_fix");

      if (
        (payload.originalWord && /'/.test(normalizePlaygroundToken(payload.originalWord))) ||
        (payload.replacedWord && /'/.test(normalizePlaygroundToken(payload.replacedWord))) ||
        (payload.originalWord && payload.originalWord.length >= 6)
      ) {
        markChecklist("possessive_or_d2");
      }

      if (payload.surface === "contenteditable" || payload.surface === "iframe" || inShadow) {
        markChecklist("rich_surface");
      }

      const suffix = payload.trailingPunct || "";
      pushEventLog(`Fixed "${payload.originalWord}${suffix}" -> "${payload.replacedWord}${suffix}" (${inShadow ? "shadow" : (payload.surface || "input")})`);
      return;
    }

    if (payload.type === "undo") {
      sessionUndos++;
      if (undosEl) undosEl.textContent = String(sessionUndos);
      markChecklist("backspace_undo");
      pushEventLog(`Undid "${payload.replacedWord || ""}" -> restored "${payload.originalWord || ""}"`);
      return;
    }

    if (payload.type === "autoWhitelistProgress") {
      if (payload.promoted) {
        markChecklist("auto_whitelist");
        pushEventLog(`2/2 Auto-Whitelisted "${payload.word}"!`);
      } else {
        markChecklist("backspace_undo");
        pushEventLog(`1/2 Undo for "${payload.word}" — refresh or use Embedded Frame once more to teach.`);
      }
      return;
    }

    if (payload.type === "excluded") {
      markChecklist("exclusion_guard");
      pushEventLog(`Silent (Exclusion Guard: ${payload.reason})`);
      return;
    }

    if (payload.type === "whitelisted") {
      pushEventLog(`Skipped "${payload.word}" (Personal Whitelist)`);
      return;
    }

    if (payload.type === "sessionRejected") {
      pushEventLog(`Skipped "${payload.word}" (Session Rejection Memory)`);
      return;
    }

    if (payload.type === "skipped") {
      pushEventLog(`Skipped token (${payload.reason || "boundary/URL"})`);
    }
  }

  function renderEmptyHint(container, text) {
    container.textContent = "";
    const span = document.createElement("span");
    span.className = "pg-hint";
    span.textContent = text;
    container.appendChild(span);
  }

  function renderWhitelist(list) {
    if (!whitelistTagsEl) return;
    currentWhitelist = Array.isArray(list) ? list : [];
    if (whitelistCountEl) whitelistCountEl.textContent = String(currentWhitelist.length);
    if (currentWhitelist.length === 0) {
      renderEmptyHint(whitelistTagsEl, "No custom words learned yet.");
      return;
    }
    whitelistTagsEl.textContent = "";
    currentWhitelist.forEach((word) => {
      const tag = document.createElement("span");
      tag.className = "pg-tag";
      tag.textContent = word;

      const btn = document.createElement("span");
      btn.className = "pg-remove-btn";
      btn.textContent = " ×";
      btn.addEventListener("click", () => removeWhitelistWord(word));

      tag.appendChild(btn);
      whitelistTagsEl.appendChild(tag);
    });
  }

  function _buildCleanUndoCounts(rawCounts, excludeKey = null) {
    const clean = Object.create(null);
    if (!rawCounts || typeof rawCounts !== "object") return {};
    for (const k of Object.keys(rawCounts)) {
      if (k === "__proto__" || k === excludeKey || !Object.hasOwn(rawCounts, k)) continue;
      const v = rawCounts[k];
      if (Number.isFinite(v) && v > 0) clean[k] = Math.floor(v);
    }
    return Object.assign({}, clean);
  }

  function renderUndoCounts(counts) {
    if (!undoCountsListEl) return;
    currentUndoCounts = counts && typeof counts === "object" ? counts : {};
    const keys = Object.keys(currentUndoCounts).filter(
      (k) => k !== "__proto__" && Object.hasOwn(currentUndoCounts, k) && Number.isFinite(currentUndoCounts[k]) && currentUndoCounts[k] > 0
    );
    if (keys.length === 0) {
      renderEmptyHint(undoCountsListEl, "None waiting for 2nd undo.");
      return;
    }
    undoCountsListEl.textContent = "";
    keys.forEach((word) => {
      const badge = document.createElement("span");
      badge.className = "pg-tag pending";
      badge.textContent = `${word} (${Math.floor(currentUndoCounts[word])}/2)`;

      const btn = document.createElement("span");
      btn.className = "pg-remove-btn";
      btn.textContent = " ×";
      btn.addEventListener("click", () => removePendingUndoWord(word));

      badge.appendChild(btn);
      undoCountsListEl.appendChild(badge);
    });
  }

  function removePendingUndoWord(word) {
    const target = normalizePlaygroundToken(word);
    if (!target || target === "__proto__") return;
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;

    chrome.storage.local.get(["undoCounts"], (res) => {
      const nextCounts = _buildCleanUndoCounts(res?.undoCounts || currentUndoCounts, target);
      renderUndoCounts(nextCounts);
      chrome.storage.local.set({ undoCounts: nextCounts });
    });
  }

  function addWhitelistWord() {
    if (!whitelistInput) return;
    const raw = normalizePlaygroundToken(whitelistInput.value);
    if (!raw) return;
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;

    chrome.storage.local.get(["whitelist"], (res) => {
      const existing = Array.isArray(res?.whitelist)
        ? res.whitelist.map((w) => normalizePlaygroundToken(w)).filter(Boolean)
        : currentWhitelist.slice();
      if (!existing.includes(raw)) {
        existing.push(raw);
        renderWhitelist(existing);
        chrome.storage.local.set({ whitelist: existing }, () => {
          whitelistInput.value = "";
        });
      } else {
        whitelistInput.value = "";
      }
    });
  }

  function removeWhitelistWord(word) {
    const target = normalizePlaygroundToken(word);
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;

    chrome.storage.local.get(["whitelist", "undoCounts"], (res) => {
      const existing = Array.isArray(res?.whitelist)
        ? res.whitelist.map((w) => normalizePlaygroundToken(w)).filter(Boolean)
        : currentWhitelist.slice();
      const nextList = existing.filter((w) => w !== target);
      const rawCounts = res?.undoCounts && typeof res.undoCounts === "object" ? res.undoCounts : null;

      if (rawCounts && target && target !== "__proto__" && Object.hasOwn(rawCounts, target)) {
        const cleanCounts = _buildCleanUndoCounts(rawCounts, target);
        renderWhitelist(nextList);
        renderUndoCounts(cleanCounts);
        chrome.storage.local.set({ whitelist: nextList, undoCounts: cleanCounts });
        return;
      }

      renderWhitelist(nextList);
      chrome.storage.local.set({ whitelist: nextList });
    });
  }

  if (addWhitelistBtn) {
    addWhitelistBtn.addEventListener("click", addWhitelistWord);
  }
  if (whitelistInput) {
    whitelistInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") addWhitelistWord();
    });
  }

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(["whitelist", "undoCounts"], (res) => {
      const list = Array.isArray(res?.whitelist)
        ? res.whitelist.map((w) => normalizePlaygroundToken(w)).filter(Boolean)
        : [];
      renderWhitelist(list);
      renderUndoCounts(res?.undoCounts || {});
    });

    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (changes.whitelist && Array.isArray(changes.whitelist.newValue)) {
          renderWhitelist(changes.whitelist.newValue.map((w) => normalizePlaygroundToken(w)).filter(Boolean));
        }
        if (changes.undoCounts) {
          renderUndoCounts(changes.undoCounts.newValue || {});
        }
      });
    }
  }

  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("message", (evt) => {
      if (evt.origin !== window.location.origin) return;
      if (iframeEl && evt.source !== iframeEl.contentWindow) return;
      if (evt.data && evt.data.source === "spacefix-iframe-telemetry" && evt.data.payload) {
        handleTelemetry({ ...evt.data.payload, surface: "iframe" });
      }
    });
  }

  // Initialize single ContentScriptOrchestrator with skipStatsPersistence: true
  try {
    const indexUrl = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL
      ? chrome.runtime.getURL("assets/spacefix_index.bin")
      : "../assets/spacefix_index.bin";
    const resp = await fetch(indexUrl);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const buf = await resp.arrayBuffer();
    const BinIdx = globalThis.SpaceFix?.BinaryIndex;
    const binView = BinIdx ? BinIdx.parseBinaryIndex(buf) : null;
    const OrchClass = globalThis.SpaceFix?.ContentScriptOrchestrator;
    if (!binView || !OrchClass) {
      throw new Error("Engine binary or orchestrator unavailable");
    }

    const orchestrator = new OrchClass({
      skipStatsPersistence: true,
      onTelemetry: handleTelemetry
    });
    if (!orchestrator.initialize(binView)) {
      throw new Error("Failed to initialize SpaceFix engine");
    }
    orchestrator.attachListeners();

    if (statusEl) {
      statusEl.textContent = "Ready · On-Device";
      statusEl.classList.remove("error");
    }
    return { orchestrator, handleTelemetry, renderWhitelist, renderUndoCounts };
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Engine unavailable: ${err.message}`;
      statusEl.classList.add("error");
    }
    return { orchestrator: null, handleTelemetry, renderWhitelist, renderUndoCounts };
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    initPlayground();
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { normalizePlaygroundToken, createShadowZoneInput, initPlayground };
}
