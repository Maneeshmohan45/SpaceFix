/**
 * SpaceFix Phase 4 - Embedded Iframe Box Controller
 * Strict MV3/AMO CSP compliant (zero inline scripts or handlers).
 */

async function initIframeBox() {
  try {
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.getURL) {
      return null;
    }
    const indexUrl = chrome.runtime.getURL("assets/spacefix_index.bin");
    const resp = await fetch(indexUrl);
    if (!resp.ok) return null;
    const buf = await resp.arrayBuffer();
    const BinIdx = globalThis.SpaceFix?.BinaryIndex;
    const binView = BinIdx ? BinIdx.parseBinaryIndex(buf) : null;
    const OrchClass = globalThis.SpaceFix?.ContentScriptOrchestrator;
    if (!binView || !OrchClass) return null;

    const orchestrator = new OrchClass({
      skipStatsPersistence: true,
      onTelemetry: (payload) => {
        if (typeof window !== "undefined" && window.parent && window.parent !== window) {
          window.parent.postMessage(
            { source: "spacefix-iframe-telemetry", payload },
            window.location.origin
          );
        }
      }
    });

    if (!orchestrator.initialize(binView)) return null;
    orchestrator.attachListeners();
    return orchestrator;
  } catch (_) {
    return null;
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    initIframeBox();
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { initIframeBox };
}
