/**
 * Stage 3 / Phase 2 Benchmark: Honest Resident Memory Profiler
 * Tracks both V8 JS heap (`heapUsed`) and off-heap TypedArray backing stores (`arrayBuffers` / `external`).
 */

import fs from "node:fs";
import path from "node:path";
import BinaryIndex from "../../src/shared/content/engine/binary_index.js";
import { Dictionary } from "../../src/shared/content/engine/dictionary.js";
import { SymSpell } from "../../src/shared/content/engine/symspell.js";
import { CandidateRanker } from "../../src/shared/content/engine/ranking.js";

function readMemSnapshotMb() {
  const m = process.memoryUsage();
  return {
    heapUsedMb: m.heapUsed / (1024 * 1024),
    arrayBuffersMb: (m.arrayBuffers || 0) / (1024 * 1024),
    externalMb: (m.external || 0) / (1024 * 1024),
    residentEngineMb: (m.heapUsed + (m.arrayBuffers || 0)) / (1024 * 1024)
  };
}

function toAlignedArrayBuffer(nodeBuf) {
  if (nodeBuf.byteOffset === 0 && nodeBuf.byteLength === nodeBuf.buffer.byteLength) {
    return nodeBuf.buffer;
  }
  return nodeBuf.buffer.slice(nodeBuf.byteOffset, nodeBuf.byteOffset + nodeBuf.byteLength);
}

export function runMemoryBenchmark() {
  console.log("=".repeat(70));
  console.log("Stage 3 / Phase 2: Honest V8 Heap + ArrayBuffer Memory Profiler");
  console.log("=".repeat(70));

  const baseline = readMemSnapshotMb();
  const binPath = path.resolve("src/shared/assets/spacefix_index.bin");

  // Step 1: Read unified binary asset into a single ArrayBuffer
  const rawBuf = fs.readFileSync(binPath);
  const arrayBuf = toAlignedArrayBuffer(rawBuf);
  const afterRead = readMemSnapshotMb();

  // Step 2: Zero-copy TypedArray mapping + Engine instantiation
  const binView = BinaryIndex.parseBinaryIndex(arrayBuf);
  const dict = new Dictionary(binView);
  const sym = new SymSpell(binView);
  const ranker = new CandidateRanker();
  // Retain references until after measurement
  if (!dict || !sym || !ranker) throw new Error("Engine initialization failed");

  const afterInit = readMemSnapshotMb();

  const metrics = {
    baselineHeapMb: baseline.heapUsedMb,
    baselineArrayBuffersMb: baseline.arrayBuffersMb,
    afterReadArrayBuffersMb: afterRead.arrayBuffersMb,
    afterEngineInitHeapMb: afterInit.heapUsedMb,
    afterEngineInitArrayBuffersMb: afterInit.arrayBuffersMb,
    heapUsedDeltaMb: afterInit.heapUsedMb - baseline.heapUsedMb,
    arrayBuffersDeltaMb: afterInit.arrayBuffersMb - baseline.arrayBuffersMb,
    externalDeltaMb: afterInit.externalMb - baseline.externalMb,
    totalNetMemoryMb: (afterInit.heapUsedMb - baseline.heapUsedMb) + (afterInit.arrayBuffersMb - baseline.arrayBuffersMb),
    // Backward-compatible summary key
    totalNetHeapUsedMb: afterInit.heapUsedMb - baseline.heapUsedMb
  };

  console.log("\n[1] Physical Asset Size on Disk:");
  console.log(`  spacefix_index.bin:      ${(fs.statSync(binPath).size / (1024 * 1024)).toFixed(2)} MiB`);

  console.log("\n[2] Real Resident Memory Allocation (V8 Heap + Off-Heap ArrayBuffer):");
  console.log(`  Baseline (Heap + AB):    ${baseline.residentEngineMb.toFixed(2)} MB (Heap: ${baseline.heapUsedMb.toFixed(2)}, AB: ${baseline.arrayBuffersMb.toFixed(2)})`);
  console.log(`  + ArrayBuffer Delta:     +${metrics.arrayBuffersDeltaMb.toFixed(2)} MB`);
  console.log(`  + JS Heap Delta:         +${metrics.heapUsedDeltaMb.toFixed(2)} MB`);
  console.log(`  -------------------------------------------------------------`);
  console.log(`  TOTAL RESIDENT EXPANSION (heapUsed + arrayBuffers): ${metrics.totalNetMemoryMb.toFixed(2)} MB`);

  return metrics;
}

if (process.argv[1] && process.argv[1].endsWith("run_memory.js")) {
  runMemoryBenchmark();
}
