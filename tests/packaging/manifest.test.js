import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PKG_VERSION = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf-8")).version;
const CHROMIUM_TARGETS = ["chrome", "edge"];
const ALL_TARGETS = ["chrome", "edge", "firefox"];

function verifyCommonTargetFiles(targetDir, manifest) {
  assert.equal(manifest.manifest_version, 3, "Must be Manifest V3");
  assert.equal(manifest.version, PKG_VERSION, `Manifest version must match package.json (${PKG_VERSION})`);
  assert.deepEqual(manifest.permissions, ["storage"], "Permissions must strictly contain ONLY ['storage']");
  assert.equal(manifest.host_permissions, undefined, "Must NOT request any host permissions");

  assert.ok(Array.isArray(manifest.content_scripts), "content_scripts must be an array");
  for (const scriptRelPath of manifest.content_scripts[0].js) {
    assert.ok(fs.existsSync(path.join(targetDir, scriptRelPath)), `Declared content script missing: ${scriptRelPath}`);
  }

  assert.ok(fs.existsSync(path.join(targetDir, manifest.action.default_popup)), "popup.html missing");

  assert.ok(Array.isArray(manifest.web_accessible_resources), "web_accessible_resources must be an array");
  for (const resPath of manifest.web_accessible_resources[0].resources) {
    assert.ok(fs.existsSync(path.join(targetDir, resPath)), `Declared asset missing: ${resPath}`);
  }

  // Store marketing graphics & legacy Phase 1 JSON assets must not appear in runtime dist packages
  assert.equal(fs.existsSync(path.join(targetDir, "assets", "icon300.png")), false, "icon300.png must be excluded from runtime dist");
  assert.equal(fs.existsSync(path.join(targetDir, "assets", "screenshot1.png")), false, "screenshot1.png must be excluded from runtime dist");
  assert.equal(fs.existsSync(path.join(targetDir, "assets", "dictionary.json")), false, "dictionary.json must be retired from runtime dist");
  assert.equal(fs.existsSync(path.join(targetDir, "assets", "symspell_index.bin")), false, "symspell_index.bin must be retired from runtime dist");
}

function collectRuntimeHashes(targetDir) {
  const hashes = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        const rel = path.relative(targetDir, fullPath).replaceAll("\\", "/");
        if (rel === "manifest.json") continue;
        hashes.set(rel, crypto.createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex"));
      }
    }
  };
  walk(targetDir);
  return hashes;
}

function readZipEntriesViaCentralDirectory(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  assert.ok(eocdOffset !== -1, `Valid ZIP EOCD record missing: ${zipPath}`);

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const names = [];
  let pos = cdOffset;

  for (let n = 0; n < totalEntries; n++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, `Invalid Central Directory signature at ${pos}`);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const cdName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf-8");

    assert.equal(buf.readUInt32LE(localHeaderOffset), 0x04034b50, `Invalid Local File Header at ${localHeaderOffset}`);
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhName = buf.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + lfhNameLen).toString("utf-8");
    assert.equal(lfhName, cdName, `ZIP header name mismatch between CD (${cdName}) and LFH (${lfhName})`);

    names.push(lfhName);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

test("Manifest V3: Chrome & Edge dist Packaging & Security Verification", () => {
  for (const target of CHROMIUM_TARGETS) {
    const distDir = path.resolve("dist", target);
    const manifestPath = path.join(distDir, "manifest.json");
    assert.ok(fs.existsSync(manifestPath), `dist/${target}/manifest.json must exist`);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    verifyCommonTargetFiles(distDir, manifest);

    assert.ok(manifest.background?.service_worker, `${target}: background.service_worker must be declared`);
    assert.ok(fs.existsSync(path.join(distDir, manifest.background.service_worker)), `${target}: service worker missing`);
    assert.equal(manifest.web_accessible_resources[0].use_dynamic_url, true, `${target}: use_dynamic_url must be enabled`);
    assert.equal(manifest.browser_specific_settings, undefined, `${target}: Chromium manifest must not include gecko settings`);
  }
});

test("Manifest V3: Firefox dist Packaging & AMO Security Verification", () => {
  const distDir = path.resolve("dist", "firefox");
  const manifestPath = path.join(distDir, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), "dist/firefox/manifest.json must exist");

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  verifyCommonTargetFiles(distDir, manifest);

  assert.ok(manifest.browser_specific_settings?.gecko, "browser_specific_settings.gecko must exist");
  assert.equal(manifest.browser_specific_settings.gecko.id, "spacefix@maneeshmohan.com", "AMO ID must match specification");
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, "109.0", "Minimum Firefox version must be 109.0");
  assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions, { required: ["none"] });

  assert.ok(Array.isArray(manifest.background?.scripts), "Firefox background.scripts must be an array");
  assert.ok(fs.existsSync(path.join(distDir, manifest.background.scripts[0])), "Firefox background script missing");
  assert.equal(manifest.web_accessible_resources[0].use_dynamic_url, undefined, "Firefox must NEVER declare use_dynamic_url");
});

test("Multi-Browser Dist Parity & POSIX Zip Archive Verification", () => {
  const baseline = collectRuntimeHashes(path.resolve("dist", ALL_TARGETS[0]));

  for (const target of ALL_TARGETS) {
    const targetHashes = collectRuntimeHashes(path.resolve("dist", target));
    assert.deepEqual(targetHashes, baseline, `dist/${target} runtime files must match shared baseline byte-for-byte`);

    const zipPath = path.resolve("dist", "packages", `spacefix-${target}-v${PKG_VERSION}.zip`);
    assert.ok(fs.existsSync(zipPath), `Package zip missing: ${zipPath}`);

    const entries = readZipEntriesViaCentralDirectory(zipPath);
    assert.ok(entries.includes("manifest.json"), `${target} zip must contain root manifest.json`);
    assert.ok(entries.includes("assets/spacefix_index.bin"), `${target} zip must contain assets/spacefix_index.bin`);
    assert.ok(entries.includes("content/engine/binary_index.js"), `${target} zip must contain binary_index.js`);
    assert.equal(entries.some((name) => name.includes("\\")), false, `${target} zip must contain zero Windows backslashes`);
  }
});
