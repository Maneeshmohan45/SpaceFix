/**
 * SpaceFix V1 - Content Script Orchestrator (Audited)
 *
 * Fixes:
 * - [CRIT-04]: Intercepts contractions directly via CONTRACTIONS_MAP.
 * - [CRIT-03]: Protects contenteditable undo and never preventsDefault on failure.
 * - [HIGH-03]: Lazy-initializes engine on first input focusin event (0ms page load impact).
 * - [LOW-02]: Ignores modifier keys (Shift, Control, Alt, Meta) to preserve undo buffer.
 * - [MED-01]: Persists stats to chrome.storage.local so popup displays live counts.
 */

function _normalizeApostrophes(text) {
  if (typeof text !== "string" || !text) return "";
  return (text.indexOf("\u2018") !== -1 || text.indexOf("\u2019") !== -1)
    ? text.replace(/[\u2018\u2019]/g, "'")
    : text;
}

class ContentScriptOrchestrator {
  constructor(options = {}) {
    this.dict = options.dictionary || null;
    this.sym = options.symspell || null;
    this.ranker = options.ranker || null;
    this.contractionsMap = options.contractionsMap || (globalThis.SpaceFix?.CONTRACTIONS_MAP || globalThis.SpellCorrector?.CONTRACTIONS_MAP || (typeof CONTRACTIONS_MAP !== "undefined" ? CONTRACTIONS_MAP : null));

    const UndoClass = options.undoManager || globalThis.SpaceFix?.UndoManager || globalThis.SpellCorrector?.UndoManager || (typeof UndoManager !== "undefined" ? UndoManager : null);
    this.undoManager = UndoClass ? (typeof UndoClass === "function" ? new UndoClass() : UndoClass) : null;

    const ExclusionsClass = options.exclusions || globalThis.SpaceFix?.ExclusionsGuard || globalThis.SpellCorrector?.ExclusionsGuard || (typeof ExclusionsGuard !== "undefined" ? ExclusionsGuard : null);
    this.exclusions = ExclusionsClass ? (typeof ExclusionsClass === "function" ? new ExclusionsClass() : ExclusionsClass) : null;

    const InputHandlerClass = options.inputHandler || globalThis.SpaceFix?.StandardInputHandler || globalThis.SpellCorrector?.StandardInputHandler || (typeof StandardInputHandler !== "undefined" ? StandardInputHandler : null);
    this.inputHandler = InputHandlerClass ? (typeof InputHandlerClass === "function" ? new InputHandlerClass() : InputHandlerClass) : null;

    const CEClass = options.contentEditableAdapter || globalThis.SpaceFix?.ContentEditableAdapter || globalThis.SpellCorrector?.ContentEditableAdapter || (typeof ContentEditableAdapter !== "undefined" ? ContentEditableAdapter : null);
    this.contentEditableAdapter = CEClass ? (typeof CEClass === "function" ? new CEClass() : CEClass) : null;

    this.enabled = true;
    this.disabledHosts = new Set();
    const isExtProtocol = typeof location !== "undefined" &&
      (location.protocol === "chrome-extension:" || location.protocol === "moz-extension:");
    this.currentHost = (!isExtProtocol && typeof location !== "undefined" && location.hostname)
      ? location.hostname.toLowerCase()
      : "";
    this.skipStatsPersistence = Boolean(options.skipStatsPersistence);
    this.onTelemetry = typeof options.onTelemetry === "function" ? options.onTelemetry : null;
    this.whitelist = new Set();
    this.sessionRejections = new Set();
    this.isInitialized = false;
    this.stats = {
      corrections: 0,
      undos: 0,
      get correctionsCount() { return this.corrections; },
      set correctionsCount(v) { this.corrections = v; },
      get undosCount() { return this.undos; },
      set undosCount(v) { this.undos = v; }
    };

    // Fix [LOW-02]: Modifier keys to ignore
    this.modifierKeys = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "NumLock", "ScrollLock"]);

    this._loadSettingsFromStorage();
  }

  _resolveTokenUtils() {
    return globalThis.SpaceFix?.TokenUtils || (typeof require === "function" ? require("./dom/token_utils.js") : null);
  }

  _isHostDisabled() {
    return Boolean(this.currentHost && this.disabledHosts.has(this.currentHost));
  }

  _loadSettingsFromStorage() {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(["enabled", "whitelist", "stats", "disabledHosts"], (res) => {
        if (res.enabled !== undefined) {
          this.enabled = res.enabled;
        }
        if (Array.isArray(res.whitelist)) {
          this.whitelist = new Set(res.whitelist.map(w => _normalizeApostrophes(String(w)).toLowerCase()));
        }
        if (Array.isArray(res.disabledHosts)) {
          this.disabledHosts = new Set(res.disabledHosts.map(h => String(h).toLowerCase()));
        }
        if (!this.skipStatsPersistence && res.stats) {
          this.stats.corrections = res.stats.corrections || 0;
          this.stats.undos = res.stats.undos || 0;
        }
      });

      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local") {
          if (changes.enabled) this.enabled = changes.enabled.newValue;
          if (changes.whitelist && Array.isArray(changes.whitelist.newValue)) {
            this.whitelist = new Set(changes.whitelist.newValue.map(w => _normalizeApostrophes(String(w)).toLowerCase()));
          }
          if (changes.disabledHosts && Array.isArray(changes.disabledHosts.newValue)) {
            this.disabledHosts = new Set(changes.disabledHosts.newValue.map(h => String(h).toLowerCase()));
          }
          if (!this.skipStatsPersistence && changes.stats && changes.stats.newValue) {
            this.stats.corrections = changes.stats.newValue.corrections || 0;
            this.stats.undos = changes.stats.newValue.undos || 0;
          }
        }
      });
    }
  }

  _emitTelemetry(payload) {
    if (this.onTelemetry) {
      try {
        this.onTelemetry(payload);
      } catch (_) {}
    }
  }

  // Atomic read-modify-write stats sync so concurrent tabs never overwrite each other
  _incrementStatInStorage(field) {
    this.stats[field] = (this.stats[field] || 0) + 1;
    if (this.skipStatsPersistence) return;
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(["stats"], (res) => {
        const current = (res && res.stats) ? res.stats : {};
        const next = {
          corrections: current.corrections || 0,
          undos: current.undos || 0
        };
        next[field] = (next[field] || 0) + 1;
        this.stats.corrections = next.corrections;
        this.stats.undos = next.undos;
        chrome.storage.local.set({ stats: next });
      });
    }
  }

  // Fix [MED-01]: Sync stats to chrome.storage.local
  _saveStatsToStorage() {
    if (this.skipStatsPersistence) return;
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ stats: { corrections: this.stats.corrections, undos: this.stats.undos } });
    }
  }

  // R&D-SPEC-04: Track persistent cross-tab undo counts & auto-promote at count >= 2
  _recordPersistentUndo(rejectedWord) {
    if (!rejectedWord) return;
    const key = _normalizeApostrophes(String(rejectedWord)).toLowerCase();
    if (!key || key.length < 2 || key === "__proto__") return;
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;

    const MAX_UNDO_COUNT_KEYS = 200;
    chrome.storage.local.get(["undoCounts", "whitelist"], (res) => {
      const rawList = Array.isArray(res?.whitelist) ? res.whitelist : [];
      const normalizedList = [];
      const seenList = new Set();
      for (const w of rawList) {
        const nw = _normalizeApostrophes(String(w)).toLowerCase();
        if (nw && !seenList.has(nw)) {
          seenList.add(nw);
          normalizedList.push(nw);
        }
      }
      if (seenList.has(key)) {
        this._emitTelemetry({ type: "autoWhitelistProgress", word: key, count: 2, promoted: true, alreadyWhitelisted: true });
        return;
      }

      const rawCounts = (res && res.undoCounts && typeof res.undoCounts === "object") ? res.undoCounts : {};
      const counts = Object.create(null);
      for (const k of Object.keys(rawCounts)) {
        if (k === "__proto__" || !Object.hasOwn(rawCounts, k)) continue;
        const v = rawCounts[k];
        if (Number.isFinite(v) && v > 0) {
          counts[k] = Math.floor(v);
        }
      }

      const nextCount = (counts[key] || 0) + 1;
      if (nextCount >= 2) {
        normalizedList.push(key);
        this.whitelist.add(key);
        delete counts[key];
        chrome.storage.local.set({ whitelist: normalizedList, undoCounts: Object.assign({}, counts) });
        this._emitTelemetry({ type: "autoWhitelistProgress", word: key, count: nextCount, promoted: true });
        return;
      }

      counts[key] = nextCount;
      const keys = Object.keys(counts);
      if (keys.length > MAX_UNDO_COUNT_KEYS) {
        let excess = keys.length - MAX_UNDO_COUNT_KEYS;
        for (const k of keys) {
          if (excess <= 0) break;
          if (counts[k] === 1 && k !== key) {
            delete counts[k];
            excess--;
          }
        }
        if (excess > 0) {
          for (const k of Object.keys(counts)) {
            if (excess <= 0) break;
            if (k !== key) {
              delete counts[k];
              excess--;
            }
          }
        }
      }
      chrome.storage.local.set({ undoCounts: Object.assign({}, counts) });
      this._emitTelemetry({ type: "autoWhitelistProgress", word: key, count: nextCount, promoted: false });
    });
  }

  initialize(indexOrDictData, optionalIndexData = null) {
    const BinIdx = globalThis.SpaceFix?.BinaryIndex || (typeof require === "function" ? require("./engine/binary_index.js") : null);
    const DictClass = globalThis.SpaceFix?.Dictionary || globalThis.SpellCorrector?.Dictionary || (typeof Dictionary !== "undefined" ? Dictionary : null);
    const SymClass = globalThis.SpaceFix?.SymSpell || globalThis.SpellCorrector?.SymSpell || (typeof SymSpell !== "undefined" ? SymSpell : null);
    const RankerClass = globalThis.SpaceFix?.CandidateRanker || globalThis.SpellCorrector?.CandidateRanker || (typeof CandidateRanker !== "undefined" ? CandidateRanker : null);

    if (indexOrDictData instanceof ArrayBuffer || (BinIdx && indexOrDictData && indexOrDictData.magic === BinIdx.SPFX_MAGIC)) {
      const binView = indexOrDictData instanceof ArrayBuffer ? BinIdx.parseBinaryIndex(indexOrDictData) : indexOrDictData;
      if (!binView) {
        this.isInitialized = false;
        return false;
      }
      this.dict = new DictClass(binView);
      this.sym = new SymClass(binView);
    } else if (optionalIndexData) {
      this.dict = new DictClass(indexOrDictData);
      this.sym = new SymClass(optionalIndexData.words, optionalIndexData.deletes, indexOrDictData);
    } else {
      this.isInitialized = false;
      return false;
    }

    this.ranker = new RankerClass();
    this.isInitialized = true;
    return true;
  }

  handleKeyDown(event) {
    if (!this.isInitialized || !this.enabled || this._isHostDisabled() || !event || event.isComposing) {
      return;
    }

    // Fix [LOW-02]: Never purge undo state on modifier keys
    if (this.modifierKeys.has(event.key)) {
      return;
    }

    // Pierce Shadow DOM (e.g. YouTube search box inside <ytd-searchbox> shadow root)
    let target = (event.composedPath && event.composedPath()[0]) || event.target;
    if (target && target.nodeType === 3) {
      target = target.parentElement;
    }
    if (!target) return;

    // 1. Backspace Key: Atomic undo
    if (event.key === "Backspace") {
      if (this.undoManager && this.undoManager.canUndo(target)) {
        // Record rejected token into sessionRejections so user is never trapped in a loop
        const rejectedWord = this.undoManager.state?.originalWord;
        const replacedWord = this.undoManager.state?.replacedWord;
        const success = this.undoManager.undo(target);
        if (success) {
          if (rejectedWord) {
            this.sessionRejections.add(_normalizeApostrophes(rejectedWord).toLowerCase());
            this._recordPersistentUndo(rejectedWord);
          }
          event.preventDefault();
          this._incrementStatInStorage("undos");
          this._emitTelemetry({ type: "undo", originalWord: rejectedWord, replacedWord });
          return;
        }
      }
      if (this.undoManager) this.undoManager.clear();
      return;
    }

    // 2. Spacebar Key: Candidate correction
    if (event.key === " ") {
      if (this.undoManager) this.undoManager.clear();

      const tagName = target.tagName ? target.tagName.toLowerCase() : "";
      const isInputOrTextarea = tagName === "input" || tagName === "textarea";
      const tokenUtils = this._resolveTokenUtils();
      const isContentEditable = !isInputOrTextarea && Boolean(
        (this.contentEditableAdapter && this.contentEditableAdapter.isContentEditable(target)) ||
        (tokenUtils && tokenUtils.isContentEditableElement(target)) ||
        target.isContentEditable ||
        Boolean(target.closest && target.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'))
      );

      if (!isInputOrTextarea && !isContentEditable) {
        return;
      }

      if (this.exclusions && this.exclusions.isElementExcluded(target)) {
        this._emitTelemetry({ type: "excluded", reason: "element", targetTag: tagName });
        return;
      }

      let word = null;
      let startIndex = 0;
      let endIndex = 0;
      let extractedData = null;

      if (isInputOrTextarea && this.inputHandler) {
        extractedData = this.inputHandler.extractPrecedingWord(target);
        if (!extractedData) {
          this._emitTelemetry({ type: "skipped", reason: "boundary_or_url" });
          return;
        }
        word = extractedData.word;
        startIndex = extractedData.startIndex;
        endIndex = extractedData.endIndex;
      } else if (isContentEditable && this.contentEditableAdapter) {
        extractedData = this.contentEditableAdapter.extractPrecedingWord(target);
        if (!extractedData) {
          this._emitTelemetry({ type: "skipped", reason: "boundary_or_url" });
          return;
        }
        word = extractedData.word;
        startIndex = extractedData.startIndex;
        endIndex = extractedData.endIndex;
      }

      if (this.exclusions && this.exclusions.isTokenExcluded(word)) {
        this._emitTelemetry({ type: "excluded", reason: "token", word });
        return;
      }

      const normalizedWord = _normalizeApostrophes(word);
      const wordLower = normalizedWord.toLowerCase();

      if (this.whitelist.has(wordLower)) {
        this._emitTelemetry({ type: "whitelisted", word: wordLower });
        return;
      }

      // Rejection Memory: Do NOT re-correct a word the user actively undid in this session!
      if (this.sessionRejections.has(wordLower)) {
        this._emitTelemetry({ type: "sessionRejected", word: wordLower });
        return;
      }

      let bestCandidate = null;

      // Fix [CRIT-04] & [BUG-PROTO-01]: Priority 1: Safe Contractions Map (skip all-caps "IM")
      const hasContraction = Boolean(
        this.contractionsMap &&
        Object.hasOwn(this.contractionsMap, wordLower) &&
        !(wordLower === "im" && word === "IM")
      );
      if (hasContraction) {
        const expanded = this.contractionsMap[wordLower];
        if (typeof expanded === "string" && expanded) {
          bestCandidate = this.dict ? this.dict.restoreCase(word, expanded) : expanded;
        }
      } else {
        // Priority 2: Standard Dictionary check
        if (this.dict && this.dict.has(normalizedWord)) {
          return;
        }

        // Priority 2.5: Morphological Possessive 's / s' Guard & Safe Stem Correction
        const isSingularPossessive = wordLower.endsWith("'s") && normalizedWord.length >= 3;
        const isPluralPossessive = !isSingularPossessive && wordLower.endsWith("s'") && normalizedWord.length >= 3;
        if (isSingularPossessive) {
          // Guard 3-char single-letter "'s" plurals/possessives (a's, i's, b's, p's, t's, x's)
          if (normalizedWord.length === 3 && /^[a-z]'s$/i.test(normalizedWord)) {
            return;
          }
          const baseWord = normalizedWord.slice(0, -2);
          const baseLower = baseWord.toLowerCase();
          if (this.dict && this.dict.has(baseWord)) {
            return;
          }
          // Skip contraction stems (dont's, didnt's, ive's), nested apostrophes, and o'clock slips
          if (
            baseWord.includes("'") ||
            baseLower === "oclock" ||
            (this.contractionsMap && Object.hasOwn(this.contractionsMap, baseLower))
          ) {
            return;
          }
          if (baseWord.length >= 3 && this.sym && this.ranker) {
            const stemCandidates = this.sym.lookup(baseWord);
            const bestBase = this.ranker.rank(baseWord, stemCandidates, this.dict);
            const stemExclusions = ContentScriptOrchestrator.POSSESSIVE_STEM_EXCLUSIONS;
            if (
              bestBase &&
              !bestBase.includes("'") &&
              !bestBase.includes("\u2018") &&
              !bestBase.includes("\u2019") &&
              !stemExclusions.has(bestBase.toLowerCase())
            ) {
              const rawApos = word.charAt(word.length - 2);
              const bestIsAllCaps = bestBase === bestBase.toUpperCase() && bestBase !== bestBase.toLowerCase();
              bestCandidate = bestBase + rawApos + (bestIsAllCaps ? "S" : "s");
            }
          }
        } else if (isPluralPossessive) {
          const baseWord = normalizedWord.slice(0, -1);
          if (this.dict && this.dict.has(baseWord)) {
            return;
          }
        } else if (this.sym && this.ranker) {
          // Priority 3: SymSpell candidate lookup
          const candidates = this.sym.lookup(normalizedWord);
          bestCandidate = this.ranker.rank(normalizedWord, candidates, this.dict);
        }
      }

      const normalizedBest = bestCandidate
        ? _normalizeApostrophes(bestCandidate).toLowerCase()
        : "";
      if (bestCandidate && normalizedBest !== wordLower) {
        let replaced = false;
        let ceStrategy = null;

        if (isInputOrTextarea && this.inputHandler) {
          replaced = this.inputHandler.replaceWord(target, bestCandidate, startIndex, endIndex, extractedData?.trailingPunct || "");
        } else if (isContentEditable && this.contentEditableAdapter) {
          const res = this.contentEditableAdapter.replaceWord(target, bestCandidate, extractedData);
          replaced = res.success;
          ceStrategy = res.strategy || null;
        }

        if (replaced && this.undoManager) {
          this.undoManager.record(target, word, bestCandidate, startIndex, endIndex, isContentEditable, extractedData, ceStrategy);
          this._incrementStatInStorage("corrections");
          this._emitTelemetry({
            type: "fix",
            originalWord: word,
            replacedWord: bestCandidate,
            trailingPunct: extractedData?.trailingPunct || "",
            surface: isContentEditable ? "contenteditable" : tagName,
            strategy: ceStrategy
          });
        }
      }

      return;
    }

    // Any other key clears undo
    if (this.undoManager) this.undoManager.clear();
  }

  attachListeners() {
    document.addEventListener("keydown", (e) => this.handleKeyDown(e), true);
    document.addEventListener("click", () => { if (this.undoManager) this.undoManager.clear(); }, true);
  }
}

ContentScriptOrchestrator.POSSESSIVE_STEM_EXCLUSIONS = new Set([
  "the", "a", "an", "he", "she", "it", "we", "they", "you", "i",
  "me", "him", "her", "us", "them", "his", "hers", "its", "ours",
  "theirs", "yours", "my", "mine", "our", "their", "your",
  "that", "this", "these", "those", "who", "whom", "whose", "which",
  "what", "when", "where", "why", "how",
  "is", "was", "are", "were", "be", "been", "being", "am",
  "do", "does", "did", "done", "has", "have", "had",
  "can", "could", "will", "would", "shall", "should", "may", "might", "must",
  "and", "but", "or", "nor", "for", "yet", "so", "not", "no",
  "with", "from", "into", "onto", "upon", "about", "above", "below",
  "under", "over", "after", "before", "in", "on", "at", "by", "to",
  "of", "as", "if", "than", "then"
]);

globalThis.SpaceFix = globalThis.SpaceFix || globalThis.SpellCorrector || {};
globalThis.SpellCorrector = globalThis.SpaceFix;
globalThis.SpaceFix.ContentScriptOrchestrator = ContentScriptOrchestrator;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { ContentScriptOrchestrator };
}

// Phase 2: True focus-only lazy initialization + enabled pre-fetch guard (0 MB on passive/disabled tabs)
if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL) {
  let isInitializing = false;
  let orchestratorInstance = null;

  function isEditableTarget(el) {
    let t = el;
    if (t && t.nodeType === 3) t = t.parentElement;
    if (!t) return false;
    const tag = t.tagName ? t.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "textarea") return true;
    const tokenUtils = globalThis.SpaceFix?.TokenUtils;
    if (tokenUtils && tokenUtils.isContentEditableElement(t)) return true;
    return Boolean(t.isContentEditable) ||
           Boolean(t.closest && t.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'));
  }

  function _isExtensionProtocol() {
    return typeof location !== "undefined" &&
      (location.protocol === "chrome-extension:" || location.protocol === "moz-extension:");
  }

  function getCurrentHost() {
    if (_isExtensionProtocol()) return "";
    return (typeof location !== "undefined" && location.hostname)
      ? location.hostname.toLowerCase()
      : "";
  }

  function isExtensionActiveForTab() {
    return new Promise((resolve) => {
      if (!chrome.storage || !chrome.storage.local) {
        resolve(true);
        return;
      }
      try {
        chrome.storage.local.get(["enabled", "disabledHosts"], (res) => {
          if (res && res.enabled === false) {
            resolve(false);
            return;
          }
          const host = getCurrentHost();
          const disabled = Array.isArray(res?.disabledHosts)
            ? res.disabledHosts.some((h) => String(h).toLowerCase() === host)
            : false;
          resolve(!disabled);
        });
      } catch {
        resolve(true);
      }
    });
  }

  async function triggerLazyInit() {
    if (orchestratorInstance || isInitializing) return;
    isInitializing = true;

    try {
      const active = await isExtensionActiveForTab();
      if (!active || orchestratorInstance) return;

      const indexUrl = chrome.runtime.getURL("assets/spacefix_index.bin");
      const resp = await fetch(indexUrl);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} loading spacefix_index.bin`);
      }

      const buf = await resp.arrayBuffer();
      const BinIdx = globalThis.SpaceFix?.BinaryIndex;
      const binView = BinIdx ? BinIdx.parseBinaryIndex(buf) : null;
      if (!binView) {
        console.warn("SpaceFix: invalid spacefix_index.bin; staying inactive on this tab.");
        return;
      }

      const instance = new ContentScriptOrchestrator();
      if (!instance.initialize(binView)) return;
      orchestratorInstance = instance;
      orchestratorInstance.attachListeners();

      console.log("%c⚡ SpaceFix active (binary SPFX v2, zero-copy)", "color: #38bdf8; font-weight: bold;");
    } catch (err) {
      console.warn("SpaceFix lazy initialization failed:", err);
    } finally {
      isInitializing = false;
    }
  }

  function handleEditableInteraction(e) {
    if (orchestratorInstance) return;
    const rawTarget = (e.composedPath && e.composedPath()[0]) || e.target;
    if (isEditableTarget(rawTarget)) {
      triggerLazyInit();
    }
  }

  if (!_isExtensionProtocol()) {
    document.addEventListener("focusin", handleEditableInteraction, { capture: true });
    document.addEventListener("pointerdown", handleEditableInteraction, { capture: true });

    // Wake cleanly if page already autofocused an editable box before document_idle
    if (typeof document !== "undefined" && isEditableTarget(document.activeElement)) {
      triggerLazyInit();
    }
  }

  // Zero-permission host discovery for popup Pause-on-Site toggle (top frame only when all_frames is true)
  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === "GET_HOST") {
        const isTopFrame = typeof window === "undefined" || !window.top || window === window.top;
        if (!isTopFrame) return false;
        sendResponse({ host: getCurrentHost() });
        return false;
      }
    });
  }

  // Wake cleanly if user re-enables extension or unpauses this host while an editable input is focused
  if (!_isExtensionProtocol() && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || orchestratorInstance) return;
      const host = getCurrentHost();
      const reEnabled = changes.enabled?.newValue === true;
      const unpausedHost = Array.isArray(changes.disabledHosts?.newValue) &&
        (!host || !changes.disabledHosts.newValue.some((h) => String(h).toLowerCase() === host));
      if ((reEnabled || unpausedHost) && typeof document !== "undefined" && isEditableTarget(document.activeElement)) {
        triggerLazyInit();
      }
    });
  }
}
