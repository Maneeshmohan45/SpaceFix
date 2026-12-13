import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import BinaryIndex from '../src/shared/content/engine/binary_index.js';
import { Dictionary } from '../src/shared/content/engine/dictionary.js';
import { SymSpell } from '../src/shared/content/engine/symspell.js';
import { CandidateRanker } from '../src/shared/content/engine/ranking.js';
import { CONTRACTIONS_MAP } from '../src/shared/content/engine/contractions.js';

const PKG_VERSION = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;

function loadSharedBinaryView() {
  const raw = fs.readFileSync(path.resolve('src/shared/assets/spacefix_index.bin'));
  const ab = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
    ? raw.buffer
    : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  return BinaryIndex.parseBinaryIndex(ab);
}

test('Firefox QA Audit: Manifest V3 & AMO Compliance', () => {
  const manifestPath = path.resolve('dist/firefox/manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'dist/firefox/manifest.json must exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  // 1. Manifest V3
  assert.equal(manifest.manifest_version, 3, 'Firefox build must be Manifest V3');
  assert.equal(manifest.version, PKG_VERSION, `Firefox manifest version must match ${PKG_VERSION}`);

  // 2. Gecko settings for Mozilla AMO
  assert.ok(manifest.browser_specific_settings?.gecko, 'browser_specific_settings.gecko must exist');
  assert.equal(manifest.browser_specific_settings.gecko.id, 'spacefix@maneeshmohan.com', 'Gecko ID must match specification');
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, '109.0', 'Gecko strict_min_version must be 109.0');
  assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions, { required: ['none'] });

  // 3. Strict Offline Security (Zero network permissions)
  assert.deepEqual(manifest.permissions, ['storage'], 'Must strictly request only storage');
  assert.equal(manifest.host_permissions, undefined, 'Must not request any host permissions');

  // 4. Background scripts array & clean web_accessible_resources
  assert.ok(Array.isArray(manifest.background?.scripts), 'background.scripts must be an array in Firefox');
  assert.equal(manifest.background.scripts[0], 'background/service_worker.js');
  assert.deepEqual(manifest.web_accessible_resources[0].resources, ['assets/spacefix_index.bin']);
  assert.equal(manifest.web_accessible_resources[0].use_dynamic_url, undefined);
});

test('Firefox QA Audit: Unified Binary Asset & Engine Integrity', () => {
  const binPath = path.resolve('dist/firefox/assets/spacefix_index.bin');
  assert.ok(fs.existsSync(binPath), 'spacefix_index.bin missing in dist/firefox');

  const raw = fs.readFileSync(binPath);
  const ab = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
    ? raw.buffer
    : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const binView = BinaryIndex.parseBinaryIndex(ab);

  assert.ok(binView, 'SPFX v2 binary view must parse cleanly');
  assert.ok(binView.wordCount >= 60000 && binView.wordCount <= 95000, 'Dictionary must contain 60k-95k curated words');
  assert.ok(binView.delTableCap >= 2097152, 'Deletion table capacity must support >= 1.3M keys');

  // Contractions safety: were and ill must not be present
  assert.equal(CONTRACTIONS_MAP['were'], undefined, 'were must NOT be in contractions map');
  assert.equal(CONTRACTIONS_MAP['ill'], undefined, 'ill must NOT be in contractions map');
  assert.equal(CONTRACTIONS_MAP["i'll"], "I'll", "i'll must expand to I'll");
});

test('Firefox QA Audit: Core Collisions, Names & Sacred Immunity Battery', () => {
  const binView = loadSharedBinaryView();
  const dict = new Dictionary(binView);
  const sym = new SymSpell(binView);
  const ranker = new CandidateRanker();

  const testMatrix = [
    // Typo Collisions (must fix)
    ['peice', 'piece'],
    ['helo', 'hello'],
    ['aple', 'apple'],
    ['wher', 'where'],
    ['som', 'some'],
    ['ocured', 'occurred'],
    ['Teh', 'The'],

    // Proper Names (must protect)
    ['Dan', 'Dan'],
    ['Ben', 'Ben'],
    ['Ron', 'Ron'],
    ['Tim', 'Tim'],
    ['mohan', 'mohan'],
    ['Mohan', 'Mohan'],
    ['charmi', 'charmi'],
    ['sai', 'sai'],
    ['prasad', 'prasad'],
    ['rekha', 'rekha'],

    // Sacred Deities (must protect)
    ['jesus', 'jesus'],
    ['Jesus', 'Jesus'],
    ['allah', 'allah'],
    ['Allah', 'Allah'],
    ['krishna', 'krishna'],
    ['shiva', 'shiva'],

    // Valid common English words (must protect)
    ['were', 'were'],
    ['ill', 'ill']
  ];

  for (const [input, expected] of testMatrix) {
    let result;
    if (dict.has(input)) {
      result = input;
    } else {
      const cands = sym.lookup(input);
      result = ranker.rank(input, cands, dict) || input;
    }
    assert.equal(result, expected, `Firefox Engine: "${input}" must result in "${expected}", got "${result}"`);
  }
});

function listZipEntriesPortable(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset !== -1, `Valid ZIP EOCD missing in ${zipPath}`);

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let pos = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  for (let n = 0; n < totalEntries; n++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    entries.push(buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test('Firefox QA Audit: AMO Zip Archive Validation', () => {
  const zipRelPath = `dist/packages/spacefix-firefox-v${PKG_VERSION}.zip`;
  const zipPath = path.resolve(zipRelPath);
  assert.ok(fs.existsSync(zipPath), `${zipRelPath} must exist`);

  const stats = fs.statSync(zipPath);
  // High-entropy SPFX binary hash tables mean compressed zips run ~16-19 MB (gate < 25 MB per spec)
  assert.ok(stats.size > 1000000 && stats.size < 25000000, `Zip size unexpected: ${stats.size}`);

  const entries = listZipEntriesPortable(zipPath);

  assert.ok(entries.includes('manifest.json'), 'Root manifest.json must be present in zip archive');
  assert.ok(entries.includes('assets/spacefix_index.bin'), 'Unified binary SPFX index must be present in zip archive');
  assert.ok(entries.includes('content/engine/binary_index.js'), 'binary_index.js must be present in zip archive');
  assert.ok(entries.includes('content/content_script.js'), 'Content script must be present in zip archive');
  assert.equal(entries.some((name) => name.includes('\\')), false, 'Archive entries must contain zero backslashes');
});
