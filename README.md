# SpaceFix

> **Zero-latency, 100% offline in-browser auto-correct on Spacebar with single-step atomic Backspace-to-undo.**

[![Firefox Add-ons](https://img.shields.io/badge/Firefox_Add--ons-Install_Now-FF7139?style=for-the-badge&logo=firefox-browser&logoColor=white)](https://addons.mozilla.org/addon/spacefix/)
[![Edge Add-ons](https://img.shields.io/badge/Edge_Add--ons-Install_Now-0078D7?style=for-the-badge&logo=microsoft-edge&logoColor=white)](https://microsoftedge.microsoft.com/addons/detail/fkfhnopnfaedjlkgohpbhamafkcbbjjp)
[![License: All Rights Reserved](https://img.shields.io/badge/License-All_Rights_Reserved-red.svg?style=for-the-badge)](LICENSE)

SpaceFix is a lightweight browser extension (Manifest V3) built from a unified cross-browser codebase for **Chrome, Microsoft Edge, and Mozilla Firefox** to fix broken non-word typos in real time without typing lag, cloud API roundtrips, or aggressive false positives.

---

## 🌟 What SpaceFix Does

SpaceFix solves the memory, startup, and accuracy bottlenecks of traditional client-side spellcheckers:

- ⚡ **Zero Typing Latency (< 0.1 ms Engine / < 0.5 ms DOM)**: Powered by a zero-copy unified **SPFX v2** binary `ArrayBuffer` index (`spacefix_index.bin`), zero-allocation raw UTF-8 byte hash probing, and reusable `TypedArray` edit-distance buffers executing 100% inside the tab's isolated world.
- 💤 **True Focus-Only Lazy Initialization (0 MB Idle Footprint)**: Extension boot checks `enabled` status and allocates **0 MB** (`0` asset fetches) on disabled or passive tabs until an editable text field receives focus.
- 🌐 **Unified Multi-Browser MV3 Core**: One shared runtime under `src/shared/` compiles cleanly into Chrome, Edge, and Firefox target manifests via `scripts/build_extensions.py` and passes Mozilla `addons-linter` with zero errors.
- ⌫ **Single-Step Atomic Backspace-to-Undo**: If a correction is not what you wanted, pressing **Backspace once** instantly restores your exact original typo and removes the trailing phantom space.
- 🔁 **Rejection Memory (Loop Immunity)**: Once you undo a word, SpaceFix remembers your choice and **never re-corrects that word** during the editing session. Eliminates the Backspace ↔ Space infinite correction trap.
- 🧩 **Contractions Expansion**: Directly intercepts informal contractions (`cant` → `can't`, `dont` → `don't`, `wont` → `won't`, `yall` → `y'all`, `couldve` → `could've`) before dictionary lookup, with valid contractions like `I'm`, `I've`, and `I'll` preserved cleanly.
- 🛡️ **Precision Over Recall**: Follows strict confidence margins and ambiguity gating. If a token is ambiguous or missing from the vocabulary, SpaceFix **prefers doing nothing** over making a low-confidence guess.
- 💻 **Developer & Code Safe**: Automatically recognizes and ignores `snake_case` variables (`user_profile_id`), `kebab-case` classes, `camelCase` identifiers, URLs (`https://...`), email addresses, and file paths.
- ✍️ **Sentence Boundary Punctuation**: Preserves and places spaces correctly after colons (`note:`), semicolons, commas, periods, question marks, and exclamation marks.
- 🧩 **Web Applications Compatibility**: Audited and verified across modern rich-text editors and Shadow DOMs:
  - **ChatGPT** (ProseMirror `#prompt-textarea`)
  - **Google Gemini** (Angular `rich-textarea`)
  - **YouTube** (Lit / Polymer Shadow DOM search box)
  - **WhatsApp Web** (Lexical / Draft.js message composer)
  - **Gmail** (Rich contenteditable message body)
- 🔒 **100% Private & Offline**: Requires only standard `"storage"` permission. Zero analytics, zero telemetry, zero external HTTP calls.

---

## 📊 Performance & Accuracy Scorecard

Measured against the compiled unified binary index (`spacefix_index.bin`, `20.26 MiB`), Node DOM harness, and Norvig / QA4 adversarial corpora:

| Metric | Measured Current Build | Target / Baseline Comparison | Status |
| :--- | :---: | :---: | :---: |
| **Per-Tab Resident Memory (`heapUsed + arrayBuffers`)** | **20.28 MB** (`+20.26 MB` AB + `+0.02 MB` Heap) | ≤ 25.0 MB (down **-92.16%** from `258.65 MB` JSON) | 🟢 Off-heap zero-copy binary view |
| **Passive / Disabled Tab Memory** | **0 MB** | `0 MB` (`0` index fetches) | 🟢 True focus-only lazy init |
| **One-Time Zero-Copy Init Time** | **0.504 ms** | < 10.0 ms (vs `~970 ms` JSON parse) | 🟢 Instant `TypedArray` view binding |
| **Engine Keystroke Delay (`run_latency.js`, 1,000 runs)** | **0.059 ms p50** / **0.066 ms mean** (**0.180 ms p95**) | Mean ≤ 0.25 ms, p95 < 0.50 ms | 🟢 Sub-millisecond keystroke impact |
| **End-to-End DOM Cycle Latency (500 cycles)** | **0.142 ms p50** / **0.221 ms mean** (**0.466 ms p95**) | < 5.0 ms perceptible budget | 🟢 Full keydown → DOM replacement |
| **Norvig Top-1 Typo Accuracy** | **80.00%** Set 1 (`216/270`), **76.75%** Set 2 (`307/400`) | **0.00%** False Positives (`0/50`) | 🟢 Precision-first baseline parity |
| **QA4 Adversarial Audit (`qa4_audit_runner.js`)** | **265 / 268 PASS (98.88%)** | 100% valid words, names, tech, slang, code, web apps | 🟢 Baseline parity |
| **Automated Test Suites** | **75 / 75 Node** + **11 / 11 Python** PASS | 100% pass + `addons-linter` `0` errors | 🟢 All regression & binary suites green |

---

## 📂 Repository File Structure

```
SpaceFix/
├── .gitignore                      # Excludes virtual environments, caches, zips, dist/, and internal docs
├── LICENSE                         # All Rights Reserved proprietary license
├── PRIVACY.md                      # Offline extension privacy policy
├── README.md                       # Complete project overview & documentation
├── package.json                    # Node.js scripts (build, test, benchmark:*)
├── requirements.txt                # Python pipeline dependencies (pytest)
├── test_playground.html            # Standalone browser testbed for DOM & input testing
│
├── assets_store/                   # Store listing visuals separated from extension runtime bundles
│   ├── icon300.png                 # 300x300 store listing icon
│   └── screenshot1.png             # Store showcase screenshot
│
├── benchmarks/                     # Automated performance, latency & accuracy profiling
│   ├── datasets/                   # Norvig & Birkbeck error corpora
│   ├── results/                    # Machine-readable benchmark scorecards
│   └── scripts/
│       ├── run_accuracy.js         # Accuracy & false-positive profiler
│       ├── run_all.js              # Combined accuracy, latency & memory runner
│       ├── run_latency.js          # Init & per-word keystroke latency benchmark
│       └── run_memory.js           # Honest V8 Heap + ArrayBuffer memory profiler
│
├── data_pipeline/                  # Offline vocabulary curation & SPFX binary index builder
│   ├── raw_wordlists/              # SCOWL, slang, developer tools, contractions & frequency data
│   ├── scripts/
│   │   ├── build_dictionary.py     # Builds 86,436 curated lowercase words -> dictionary.json
│   │   ├── build_symspell_index.py # Compiles 1,404,360 delete keys -> unified SPFX v2 spacefix_index.bin
│   │   ├── fetch_raw_data.py       # Deterministic raw corpus downloader
│   │   └── validate_dictionary.py  # Word list sanity and integrity checks
│   ├── tests/
│   │   └── test_pipeline.py        # Pytest suite verifying dictionary, JSON baseline & SPFX v2 header
│   └── output/                     # dictionary.json, symspell_index.json & spacefix_index.bin
│
├── scripts/
│   └── build_extensions.py         # Builds Chrome, Edge & Firefox MV3 dist bundles + runs addons-linter
│
├── src/                            # Unified multi-browser extension source (single source of truth)
│   ├── shared/                     # Runtime shared identically across Chrome, Edge & Firefox
│   │   ├── assets/
│   │   │   ├── icon16.png / icon48.png / icon128.png
│   │   │   └── spacefix_index.bin  # Unified 20.26 MiB SPFX v2 binary index (zero-copy ArrayBuffer)
│   │   ├── background/
│   │   │   └── service_worker.js   # Background extension lifecycle listener
│   │   ├── content/
│   │   │   ├── content_script.js   # Orchestrator with enabled/focus-only lazy init & keydown lifecycle
│   │   │   ├── undo_manager.js     # Atomic Backspace-to-undo state machine
│   │   │   ├── dom/
│   │   │   │   ├── content_editable.js # Rich-text contenteditable adapter
│   │   │   │   ├── exclusions.js       # Passwords, code editors, and delimiter safety guard
│   │   │   │   └── input_handler.js    # Input/textarea boundary extractor & caret placer
│   │   │   └── engine/
│   │   │       ├── binary_index.js # Zero-copy SPFX v2 parser, dual-32-bit UTF-8 hasher & prober
│   │   │       ├── contractions.js # Contractions expansion map
│   │   │       ├── dictionary.js   # Zero-alloc binary dictionary lookup & case restorer
│   │   │       ├── ranking.js      # Distance, frequency & edit-type weighted confidence ranker
│   │   │       └── symspell.js     # Binary SymSpell candidate search & flat Uint16Array DL distance
│   │   └── popup/
│   │       ├── popup.html          # Extension settings UI
│   │       ├── popup.css           # Clean modern dark/light popup stylesheet
│   │       └── popup.js            # Toggle on/off, whitelist, and live stats counters
│   └── targets/                    # Per-browser manifest overrides merged by build_extensions.py
│       ├── manifest.base.json      # Shared MV3 base configuration
│       ├── chrome.json             # Google Chrome overrides
│       ├── edge.json               # Microsoft Edge overrides
│       └── firefox.json            # Mozilla Firefox Gecko MV3 overrides (spacefix@maneeshmohan.com)
│
└── tests/                          # Automated Node.js integration & regression test suites
    ├── dom/
    │   ├── content_editable.test.js
    │   ├── end_to_end_dom.test.js
    │   ├── exclusions.test.js
    │   └── input_handler.test.js
    ├── engine/
    │   ├── dictionary.test.js
    │   ├── ranking.test.js
    │   ├── real_assets_integration.test.js
    │   └── symspell.test.js
    ├── packaging/
    │   └── manifest.test.js
    ├── undo/
    │   └── undo_manager.test.js
    ├── firefox_audit.test.js               # Firefox MV3 zip integrity & size gate audit
    ├── phase1_shared_core.test.js          # Multi-browser shared core parity & store asset separation
    ├── qa2_regression.test.js              # QA-2 & QA-3 edge cases regression suite
    ├── qa4_audit_runner.js                 # 268-token fresh adversarial real-browser audit runner
    ├── qa_fixes.test.js                    # Core engine fixes validation suite
    ├── qa_phase2_binary_index.test.js      # SPFX v2 contract, 86k parity, sentinel & lazy-init suite
    └── unified_v1_verification.test.js     # End-to-end unified engine verification suite
```

*(Running `npm run build` outputs unpacked extensions to gitignored `dist/chrome/`, `dist/edge/`, `dist/firefox/` and store packages to `dist/packages/spacefix-{chrome,edge,firefox}-v1.0.1.zip`.)*

---

## 🚀 Official Store Installations

SpaceFix is officially published and live on major browser stores:

### 🦊 Mozilla Firefox
Install directly from the official Mozilla Add-ons (AMO) catalog:  
👉 **[Get SpaceFix on Firefox Browser Add-ons](https://addons.mozilla.org/addon/spacefix/)**

### 🌊 Microsoft Edge
Install directly from the official Microsoft Edge Add-ons Store:  
👉 **[Get SpaceFix on Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/fkfhnopnfaedjlkgohpbhamafkcbbjjp)**

---

## 🛠️ Building & Testing

### Build Multi-Browser Bundles (Chrome, Edge & Firefox)
Requires **Python 3.10+** (and `addons-linter` on PATH for the Firefox gate):
```bash
# Build dist/{chrome,edge,firefox}/, package ~12.20 MB .zip bundles, and run addons-linter
npm run build
```

To regenerate the curated vocabulary and unified `spacefix_index.bin` from `data_pipeline/raw_wordlists/`:
```bash
python data_pipeline/scripts/build_dictionary.py
python data_pipeline/scripts/build_symspell_index.py
```

### JavaScript Unit, DOM & Regression Suites
Requires **Node.js (v18+)**:
```bash
# Run all 75 automated tests (including shared core, SPFX v2 binary, DOM & Firefox audit)
npm test

# Run the 268-token adversarial QA audit runner
node tests/qa4_audit_runner.js
```

### Performance, Memory & Accuracy Benchmarking
```bash
# Run all benchmarks (accuracy, latency, and V8 Heap + ArrayBuffer memory)
npm run benchmark:all

# Or run individual profilers:
npm run benchmark:accuracy
npm run benchmark:latency
npm run benchmark:memory
```

### Python Data Pipeline Tests
Requires **Python 3.10+** and `pytest`:
```bash
pytest data_pipeline/tests
```

---

## 🗺️ Completed Milestones & V2 Roadmap

### ✅ Completed in V1 through Phase 2
- [x] **Unified Multi-Browser Architecture (Phase 1):** Single runtime source under `src/shared/` compiled with `src/targets/{chrome,edge,firefox}.json` via `scripts/build_extensions.py` (`12.20 MB` store zips, `addons-linter` clean).
- [x] **Unified Binary Index `SPFX` v2 (Phase 2):** Compiled `86,436` curated lowercase words + `1,404,360` deletion keys into an 8-byte-aligned zero-copy `ArrayBuffer` asset (`spacefix_index.bin`, `20.26 MiB`) with dual-32-bit zero-collision UTF-8 hashing, `Float64` Web 1T frequencies, and canonicalized contraction entries (`I'm`, `I've`, `I'll`).
- [x] **True Focus-Only Lazy Init & Zero-Alloc Hot Path:** Removed legacy 800 ms eager preload so disabled/passive tabs stay at `0 MB`; slashed per-tab resident expansion from `258.65 MB` to `20.28 MB` (`-92.16%`) and one-time init from `~970 ms` to `0.504 ms`, using zero-alloc raw byte probing and static `Uint16Array` / `Float64Array` DP buffers.
- [x] **Edit-Type-Weighted Noisy-Channel Ranker:**
  - Adjacent transposition discount (`0.65x`): resolves `peice` → `piece` over `price`.
  - Geminate omission discount (`0.60x`): resolves `helo` → `hello`, `aple` → `apple`, `leter` → `letter`, `stoped` → `stopped`.
  - Tail completion discount (`0.60x`): resolves `wher` → `where`, `som` → `some`, `ther` → `there`.
  - First-letter changed surcharge (`+1.7` decades): resolves `ocured` → `occurred` over `cured`.
- [x] Single-step atomic Backspace undo with trailing whitespace removal & session rejection memory (eliminates Backspace ↔ Space loops).
- [x] Contraction expansion map (`cant` → `can't`, `couldve` → `could've`) with valid English words (`were`, `ill`, `I'm`, `I've`, `I'll`) protected.
- [x] 2-letter token cutoff guard (`wp`, `gg`, `rn` protected) and capitalized proper noun closed-class shield (`Maya` ≠ `May`, `Peru` ≠ `Per`).
- [x] Case restoration (`Thier` → `Their`, `RECIEVE` → `RECEIVE`), sentence-boundary punctuation preservation, and exclusion guards for code identifiers, passwords, and URLs.
- [x] ProseMirror, rich-text, and Shadow DOM support (ChatGPT, Gemini, YouTube, WhatsApp Web, Gmail).
- [x] Multi-Browser MV3 releases live on **Microsoft Edge Add-ons** and **Mozilla Firefox Add-ons (AMO)**, featuring curated Indian names (*Maneesh, Mohan, Charmi, Rikku, Sai, Prasad, Rekha*), global short names (*Dan, Ben, Tim*), and deities across world faiths.

### 🔮 Planned for Next Phases / V2
- [ ] `ContentEditable` undo/punctuation parity and per-site enable/disable + 2-undo auto-whitelist controls.
- [ ] Contextual n-gram / bigram disambiguation for real-word homophones and semantic ambiguity (e.g., *"piece of cake"* vs *"market price"*).
- [ ] Layer 2 Background NLP Reviewer with non-blocking corner-badge suggestion UI.
- [ ] User custom personal dictionary and multi-language vocabulary packs (Spanish, French, German).

---

## 🛡️ Algorithmic Robustness & Precision Guarantee

SpaceFix is engineered with a strict **Precision > Recall** philosophy to guarantee zero typing lag without complex cloud dependencies.

### 1. Edit-Type Weighted Resolution
By weighting character operations (adjacent swaps, doubled letters, prefix completions) against raw unigram frequency stored in exact `Float64` precision inside `spacefix_index.bin`, SpaceFix accurately prioritizes natural typographical slips over high-frequency word collisions.

### 2. Multi-Layer Safety Guards
1. **Single-Step Atomic Undo**: If an auto-correction is not what you wanted, pressing **Backspace once** instantly restores your exact original typo and strips the trailing phantom space.
2. **Infinite Rejection Memory**: Once undone, SpaceFix remembers your rejection and **never re-corrects that word** again during that editing session, permanently preventing correction loops.
3. **Word Length & Proper Noun Shields**: Tokens under 3 letters and capitalized proper nouns are protected against unwanted single-letter mutations.

---

## 📄 License

Copyright (c) 2026 Maneesh Mohan. All Rights Reserved. See [LICENSE](LICENSE) for terms.
