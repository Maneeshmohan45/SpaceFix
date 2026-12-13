/**
 * SpaceFix V1 - Popup Controller
 * Manages enabled state, statistics display, and the user's personal whitelist.
 */

document.addEventListener("DOMContentLoaded", () => {
  const toggleEnabled = document.getElementById("toggle-enabled");
  const statusIndicator = document.getElementById("status-indicator");
  const statusText = document.getElementById("status-text");
  const statCorrections = document.getElementById("stat-corrections");
  const statUndos = document.getElementById("stat-undos");
  const whitelistInput = document.getElementById("whitelist-input");
  const addWhitelistBtn = document.getElementById("add-whitelist-btn");
  const whitelistTags = document.getElementById("whitelist-tags");

  let currentWhitelist = [];

  const toggleSitePaused = document.getElementById("toggle-site-paused");
  const siteHostLabel = document.getElementById("site-host-label");

  let currentHost = "";
  let currentGlobalEnabled = true;
  let currentDisabledHosts = [];

  function isCurrentHostPaused() {
    return Boolean(currentHost && currentDisabledHosts.includes(currentHost));
  }

  function updateStatusUI(isEnabled, isSitePaused = isCurrentHostPaused(), host = currentHost) {
    statusIndicator.classList.remove("active", "paused");
    if (!isEnabled) {
      statusText.textContent = "Disabled";
    } else if (isSitePaused && host) {
      statusIndicator.classList.add("paused");
      statusText.textContent = `Paused on ${host}`;
    } else {
      statusIndicator.classList.add("active");
      statusText.textContent = "Active on this page";
    }
  }

  function applyHostState(hostValue) {
    currentHost = hostValue ? String(hostValue).toLowerCase() : "";
    if (!currentHost) {
      if (siteHostLabel) siteHostLabel.textContent = "Unavailable on system pages";
      if (toggleSitePaused) {
        toggleSitePaused.disabled = true;
        toggleSitePaused.checked = false;
      }
      updateStatusUI(currentGlobalEnabled, false, "");
      return;
    }

    const paused = isCurrentHostPaused();
    if (siteHostLabel) siteHostLabel.textContent = currentHost;
    if (toggleSitePaused) {
      toggleSitePaused.disabled = false;
      toggleSitePaused.checked = paused;
    }
    updateStatusUI(currentGlobalEnabled, paused, currentHost);
  }

  function resolveActiveTabHost() {
    if (typeof chrome === "undefined" || !chrome.tabs || !chrome.tabs.query || !chrome.tabs.sendMessage) {
      applyHostState("");
      return;
    }

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (chrome.runtime && chrome.runtime.lastError) {
        applyHostState("");
        return;
      }
      const tabId = tabs && tabs[0] && tabs[0].id;
      if (tabId === undefined || tabId === null) {
        applyHostState("");
        return;
      }
      chrome.tabs.sendMessage(tabId, { type: "GET_HOST" }, (response) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          applyHostState("");
          return;
        }
        applyHostState(response && response.host ? response.host : "");
      });
    });
  }

  function renderWhitelist(list) {
    whitelistTags.innerHTML = "";
    if (!list || list.length === 0) {
      whitelistTags.innerHTML = "<span style='font-size:0.75rem; color:#64748b;'>No custom words added yet.</span>";
      return;
    }

    list.forEach((word) => {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = word;

      const removeBtn = document.createElement("span");
      removeBtn.className = "remove-btn";
      removeBtn.textContent = " ×";
      removeBtn.addEventListener("click", () => removeWord(word));

      tag.appendChild(removeBtn);
      whitelistTags.appendChild(tag);
    });
  }

  function _normalizePopupToken(word) {
    return String(word || "").trim().replace(/[\u2018\u2019]/g, "'").toLowerCase();
  }

  function addWord() {
    const raw = _normalizePopupToken(whitelistInput.value);
    if (!raw) return;

    chrome.storage.local.get(["whitelist"], (res) => {
      const existing = Array.isArray(res?.whitelist)
        ? res.whitelist.map((w) => _normalizePopupToken(w)).filter(Boolean)
        : currentWhitelist.slice();
      const seen = new Set(existing);
      if (!seen.has(raw)) {
        existing.push(raw);
        currentWhitelist = existing;
        chrome.storage.local.set({ whitelist: currentWhitelist }, () => {
          renderWhitelist(currentWhitelist);
          whitelistInput.value = "";
        });
      } else {
        whitelistInput.value = "";
      }
    });
  }

  function removeWord(word) {
    const target = _normalizePopupToken(word);
    chrome.storage.local.get(["whitelist", "undoCounts"], (res) => {
      const existing = Array.isArray(res?.whitelist)
        ? res.whitelist.map((w) => _normalizePopupToken(w)).filter(Boolean)
        : currentWhitelist.slice();
      currentWhitelist = existing.filter((w) => w !== target);

      const rawCounts = (res && res.undoCounts && typeof res.undoCounts === "object") ? res.undoCounts : null;
      if (rawCounts && target && target !== "__proto__" && Object.hasOwn(rawCounts, target)) {
        const nextCounts = Object.create(null);
        for (const k of Object.keys(rawCounts)) {
          if (k === "__proto__" || k === target || !Object.hasOwn(rawCounts, k)) continue;
          const v = rawCounts[k];
          if (Number.isFinite(v) && v > 0) nextCounts[k] = Math.floor(v);
        }
        chrome.storage.local.set({ whitelist: currentWhitelist, undoCounts: Object.assign({}, nextCounts) }, () => {
          renderWhitelist(currentWhitelist);
        });
        return;
      }

      chrome.storage.local.set({ whitelist: currentWhitelist }, () => {
        renderWhitelist(currentWhitelist);
      });
    });
  }

  // 1. Load initial state
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(["enabled", "stats", "whitelist", "disabledHosts"], (res) => {
      currentGlobalEnabled = res.enabled !== false;
      currentDisabledHosts = Array.isArray(res.disabledHosts)
        ? res.disabledHosts.map((h) => String(h).toLowerCase())
        : [];
      toggleEnabled.checked = currentGlobalEnabled;

      if (res.stats) {
        statCorrections.textContent = res.stats.corrections || 0;
        statUndos.textContent = res.stats.undos || 0;
      }

      currentWhitelist = Array.isArray(res.whitelist)
        ? res.whitelist.map((w) => _normalizePopupToken(w)).filter(Boolean)
        : [];
      renderWhitelist(currentWhitelist);

      updateStatusUI(currentGlobalEnabled);
      resolveActiveTabHost();
    });

    // Live sync for stats, global enable, and paused-host changes across tabs
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (changes.stats && changes.stats.newValue) {
          statCorrections.textContent = changes.stats.newValue.corrections || 0;
          statUndos.textContent = changes.stats.newValue.undos || 0;
        }
        if (changes.enabled) {
          currentGlobalEnabled = changes.enabled.newValue !== false;
          toggleEnabled.checked = currentGlobalEnabled;
          updateStatusUI(currentGlobalEnabled);
        }
        if (changes.disabledHosts && Array.isArray(changes.disabledHosts.newValue)) {
          currentDisabledHosts = changes.disabledHosts.newValue.map((h) => String(h).toLowerCase());
          const paused = isCurrentHostPaused();
          if (toggleSitePaused && currentHost) {
            toggleSitePaused.checked = paused;
          }
          updateStatusUI(currentGlobalEnabled, paused, currentHost);
        }
        if (changes.whitelist && Array.isArray(changes.whitelist.newValue)) {
          currentWhitelist = changes.whitelist.newValue.map((w) => _normalizePopupToken(w)).filter(Boolean);
          renderWhitelist(currentWhitelist);
        }
      });
    }

    // 2. Event listener for toggle switch
    toggleEnabled.addEventListener("change", () => {
      currentGlobalEnabled = toggleEnabled.checked;
      chrome.storage.local.set({ enabled: currentGlobalEnabled }, () => {
        updateStatusUI(currentGlobalEnabled);
      });
    });

    // 2b. Event listener for Pause on this site switch
    if (toggleSitePaused) {
      toggleSitePaused.addEventListener("change", () => {
        if (!currentHost) return;
        const shouldPause = toggleSitePaused.checked;
        chrome.storage.local.get(["disabledHosts"], (res) => {
          const existing = Array.isArray(res?.disabledHosts)
            ? res.disabledHosts.map((h) => String(h).toLowerCase())
            : [];
          const nextSet = new Set(existing);
          if (shouldPause) {
            nextSet.add(currentHost);
          } else {
            nextSet.delete(currentHost);
          }
          currentDisabledHosts = Array.from(nextSet);
          chrome.storage.local.set({ disabledHosts: currentDisabledHosts }, () => {
            updateStatusUI(currentGlobalEnabled, shouldPause, currentHost);
          });
        });
      });
    }

    // 3. Whitelist button & Enter key
    addWhitelistBtn.addEventListener("click", addWord);
    whitelistInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") addWord();
    });
  }

  // 4. Open bundled Test & Teach Playground (0 extra permissions needed for chrome.tabs.create)
  const openPlaygroundBtn = document.getElementById("open-playground-btn");
  if (openPlaygroundBtn) {
    openPlaygroundBtn.addEventListener("click", () => {
      if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.create && chrome.runtime && chrome.runtime.getURL) {
        chrome.tabs.create({ url: chrome.runtime.getURL("playground/playground.html") });
      }
    });
  }
});
