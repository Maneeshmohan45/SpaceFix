"""
Binary SymSpell Deletion Index Generator for SpaceFix Phase 2 (01_BINARY_INDEX_SPEC.md).

Compiles dictionary.json + hybrid Distance-1/Distance-2 deletion tables into a single
8-byte-aligned little-endian binary ArrayBuffer asset: `spacefix_index.bin` (magic "SPFX", version 2).

Key guarantees enforced at build time:
1. Exact Float64Array preservation of Web 1T word frequencies (up to 23.1B+).
2. 6-bit posting count (max 63 candidates/key) + 25-bit offset packed into `delHashVal` alongside
   bit-31 inline singleton packing (zero sentinel ambiguity for `wordId === 0` or `offset === 0`).
3. Dual-32-bit FNV/Murmur mix parameterized by `hashSeed` with automatic seed search and full
   post-build verification ensuring ZERO collisions across all deletion keys and words.
"""

import json
import os
import shutil
import struct
import time

SPFX_MAGIC = 0x58465053  # "SPFX" little-endian
SPFX_VERSION = 2
HEADER_SIZE = 64
MAX_POSTINGS_PER_DELETE = 63  # 6-bit count capacity (bits 25..30); spec allows up to 63 (current default 12)
MASK32 = 0xFFFFFFFF


def get_deletes_1(word: str) -> set[str]:
    """Generates all 1-letter deletions of a word."""
    return {word[:i] + word[i + 1 :] for i in range(len(word))}


def get_deletes_2(word: str) -> set[str]:
    """Generates all 1-letter and 2-letter deletions of a word."""
    deletes_1 = get_deletes_1(word)
    deletes_2 = set(deletes_1)
    for d1 in deletes_1:
        if len(d1) > 1:
            for i in range(len(d1)):
                deletes_2.add(d1[:i] + d1[i + 1 :])
    return deletes_2


def next_pow2_for_load(count: int, max_load: float = 0.72) -> int:
    """Choose smallest power of 2 >= 16 keeping load factor strictly below max_load."""
    cap = 16
    while count > int(cap * max_load):
        cap <<= 1
    return cap


def align8(value: int) -> int:
    """Round byte offset up to the nearest 8-byte boundary."""
    return (value + 7) & ~7


def hash_utf8_dual(key_bytes: bytes, seed: int) -> tuple[int, int]:
    """
    Deterministic dual-32-bit hash over UTF-8 bytes matching JS `Math.imul(...) >>> 0` bit-for-bit.
    Returns (h1, h2) as unsigned 32-bit integers.
    """
    h1 = (0x811C9DC5 ^ seed) & MASK32
    h2 = (0x9E3779B9 ^ ((seed * 0x85EBCA6B) & MASK32)) & MASK32

    for b in key_bytes:
        h1 = ((h1 ^ b) * 0x01000193) & MASK32
        h2 = ((h2 ^ b) * 0x1B873593) & MASK32
        h2 = ((h2 << 15) | (h2 >> 17)) & MASK32

    # Independent 32-bit avalanche finalizers
    h1 ^= h1 >> 16
    h1 = (h1 * 0x85EBCA6B) & MASK32
    h1 ^= h1 >> 13
    h1 = (h1 * 0xC2B2AE35) & MASK32
    h1 ^= h1 >> 16

    h2 ^= h2 >> 15
    h2 = (h2 * 0x2C1B3C6D) & MASK32
    h2 ^= h2 >> 12
    h2 = (h2 * 0x297A2D39) & MASK32
    h2 ^= h2 >> 15

    return h1, h2


def build_word_table(words_utf8_bytes_list: list[bytes], word_table_cap: int, seed: int) -> tuple[list[int], list[int]]:
    """Build open-addressed word lookup table (slot holds wordId + 1 so 0 means empty)."""
    word_hash_tag = [0] * word_table_cap
    word_hash_val = [0] * word_table_cap
    mask = word_table_cap - 1

    for word_id, w_bytes in enumerate(words_utf8_bytes_list):
        h1, h2 = hash_utf8_dual(w_bytes, seed)
        slot = h1 & mask
        while word_hash_val[slot] != 0:
            slot = (slot + 1) & mask
        word_hash_tag[slot] = h2
        word_hash_val[slot] = word_id + 1

    return word_hash_tag, word_hash_val


def build_del_table_zero_collision(
    encoded_deletes: list[tuple[bytes, int]],
    del_table_cap: int,
    initial_seed: int = 0,
) -> tuple[int, list[int], list[int]]:
    """
    Build open-addressed deletion hash table, searching `hashSeed` if needed so no two distinct
    deletion keys share an `h2` tag along any lookup probe path.
    """
    mask = del_table_cap - 1

    for seed in range(initial_seed, initial_seed + 256):
        del_hash_tag = [0] * del_table_cap
        del_hash_val = [0] * del_table_cap
        collision = False

        # Pass 1: Insert all keys
        for del_bytes, packed_val in encoded_deletes:
            h1, h2 = hash_utf8_dual(del_bytes, seed)
            slot = h1 & mask
            probes = 0
            while del_hash_val[slot] != 0:
                if del_hash_tag[slot] == h2:
                    collision = True
                    break
                slot = (slot + 1) & mask
                probes += 1
                if probes >= del_table_cap:
                    raise RuntimeError("delHashTable overflow")
            if collision:
                break
            del_hash_tag[slot] = h2
            del_hash_val[slot] = packed_val

        if collision:
            continue

        # Pass 2: Full post-build verification that every single deletion key resolves to its exact packed_val
        verified = True
        for del_bytes, expected_val in encoded_deletes:
            h1, h2 = hash_utf8_dual(del_bytes, seed)
            slot = h1 & mask
            probes = 0
            found_val = 0
            while del_hash_val[slot] != 0 and probes < del_table_cap:
                if del_hash_tag[slot] == h2:
                    found_val = del_hash_val[slot]
                    break
                slot = (slot + 1) & mask
                probes += 1
            if found_val != expected_val:
                verified = False
                break

        if verified:
            return seed, del_hash_tag, del_hash_val

    raise RuntimeError("Failed to find zero-collision hashSeed within 256 attempts")


def pack_spfx_binary(sorted_words: list[str], word_freq_map: dict[str, int | float], deletes_map: dict[str, list[int]]) -> bytes:
    """Pack words, frequencies, word hash table, deletion hash table, and multiPostings into SPFX bytes."""
    word_count = len(sorted_words)
    word_table_cap = next_pow2_for_load(word_count, max_load=0.72)
    del_table_cap = next_pow2_for_load(len(deletes_map), max_load=0.72)

    # 1. Word UTF-8 bytes & offsets + Float64 frequencies
    words_utf8_parts: list[bytes] = []
    word_offsets = [0] * (word_count + 1)
    word_freqs = [0.0] * word_count
    cursor = 0
    for wid, word in enumerate(sorted_words):
        w_bytes = word.encode("utf-8")
        words_utf8_parts.append(w_bytes)
        word_offsets[wid] = cursor
        cursor += len(w_bytes)
        word_freqs[wid] = float(word_freq_map[word])
    word_offsets[word_count] = cursor
    words_utf8_bytes = b"".join(words_utf8_parts)
    words_utf8_len = len(words_utf8_bytes)

    # 2. Pack deletion postings (singleton inline vs multiPostings slice)
    encoded_deletes: list[tuple[bytes, int]] = []
    multi_postings: list[int] = []

    for del_key, word_ids in deletes_map.items():
        count = len(word_ids)
        assert count >= 1, f"Empty posting list for deletion key {del_key!r}"
        assert count <= MAX_POSTINGS_PER_DELETE, f"Posting count {count} exceeds 6-bit limit ({MAX_POSTINGS_PER_DELETE}) for {del_key!r}"

        del_bytes = del_key.encode("utf-8")
        if count == 1:
            word_id = word_ids[0]
            assert 0 <= word_id < 0x80000000
            packed_val = (0x80000000 | word_id) & MASK32
        else:
            offset = len(multi_postings)
            assert offset < (1 << 25), f"multiPostings offset {offset} exceeds 25-bit range"
            packed_val = ((count << 25) | offset) & MASK32
            multi_postings.extend(word_ids)

        encoded_deletes.append((del_bytes, packed_val))

    multi_postings_len = len(multi_postings)

    # 3. Build hash tables with deterministic zero-collision verification
    hash_seed, del_hash_tag, del_hash_val = build_del_table_zero_collision(encoded_deletes, del_table_cap)
    word_hash_tag, word_hash_val = build_word_table(words_utf8_parts, word_table_cap, hash_seed)

    # Verify all words probe accurately by exact UTF-8 byte match
    word_mask = word_table_cap - 1
    for expected_wid, w_bytes in enumerate(words_utf8_parts):
        h1, h2 = hash_utf8_dual(w_bytes, hash_seed)
        slot = h1 & word_mask
        matched = -1
        for _ in range(word_table_cap):
            val = word_hash_val[slot]
            if val == 0:
                break
            if word_hash_tag[slot] == h2:
                cand_id = val - 1
                s_off, e_off = word_offsets[cand_id], word_offsets[cand_id + 1]
                if words_utf8_bytes[s_off:e_off] == w_bytes:
                    matched = cand_id
                    break
            slot = (slot + 1) & word_mask
        assert matched == expected_wid, f"Word hash verification failed for wordId={expected_wid}"

    # 4. Calculate 8-byte-aligned section offsets
    off_word_offsets = align8(HEADER_SIZE)
    off_word_freqs = align8(off_word_offsets + 4 * (word_count + 1))
    off_words_utf8 = align8(off_word_freqs + 8 * word_count)
    off_word_hash_tag = align8(off_words_utf8 + words_utf8_len)
    off_word_hash_val = align8(off_word_hash_tag + 4 * word_table_cap)
    off_del_hash_tag = align8(off_word_hash_val + 4 * word_table_cap)
    off_del_hash_val = align8(off_del_hash_tag + 4 * del_table_cap)
    off_multi_postings = align8(off_del_hash_val + 4 * del_table_cap)
    total_size = align8(off_multi_postings + 4 * multi_postings_len)

    buf = bytearray(total_size)

    # 5. Write 64-byte little-endian header
    struct.pack_into(
        "<IHH14I",
        buf,
        0,
        SPFX_MAGIC,
        SPFX_VERSION,
        0,  # flags
        word_count,
        word_table_cap,
        del_table_cap,
        multi_postings_len,
        words_utf8_len,
        hash_seed,
        off_word_offsets,
        off_word_freqs,
        off_words_utf8,
        off_word_hash_tag,
        off_word_hash_val,
        off_del_hash_tag,
        off_del_hash_val,
        off_multi_postings,
    )

    # 6. Write section payloads
    struct.pack_into(f"<{word_count + 1}I", buf, off_word_offsets, *word_offsets)
    struct.pack_into(f"<{word_count}d", buf, off_word_freqs, *word_freqs)
    buf[off_words_utf8 : off_words_utf8 + words_utf8_len] = words_utf8_bytes
    struct.pack_into(f"<{word_table_cap}I", buf, off_word_hash_tag, *word_hash_tag)
    struct.pack_into(f"<{word_table_cap}I", buf, off_word_hash_val, *word_hash_val)
    struct.pack_into(f"<{del_table_cap}I", buf, off_del_hash_tag, *del_hash_tag)
    struct.pack_into(f"<{del_table_cap}I", buf, off_del_hash_val, *del_hash_val)
    if multi_postings_len > 0:
        struct.pack_into(f"<{multi_postings_len}I", buf, off_multi_postings, *multi_postings)

    return bytes(buf)


def build_symspell_index(
    dictionary_path: str,
    output_bin_path: str,
    distance2_rank_cutoff: int = 35000,
    max_candidates_per_delete: int = 12,
    legacy_json_path: str | None = None,
) -> str:
    """Compile hybrid deletion index into unified SPFX binary format (and optional JSON baseline for parity QA)."""
    assert max_candidates_per_delete <= MAX_POSTINGS_PER_DELETE
    print("=" * 65)
    print("Building Unified Binary SymSpell Index (SPFX v2)")
    print("=" * 65)

    start_time = time.time()

    with open(dictionary_path, "r", encoding="utf-8") as f:
        raw_word_freq_map = json.load(f)

    # Canonicalize keys to lowercase so uppercase entries (e.g. "I'm") match runtime lookupWordId(view, word.toLowerCase())
    word_freq_map: dict[str, int | float] = {}
    for w, freq in raw_word_freq_map.items():
        w_lower = w.lower()
        if w_lower not in word_freq_map or freq > word_freq_map[w_lower]:
            word_freq_map[w_lower] = freq

    # Sort words descending by frequency (wordId 0 = highest frequency word)
    sorted_words = sorted(word_freq_map.keys(), key=lambda w: word_freq_map[w], reverse=True)
    print(f"Loaded {len(sorted_words):,} words from {dictionary_path}")

    deletes_map: dict[str, list[int]] = {}
    for word_id, word in enumerate(sorted_words):
        word_len = len(word)
        if word_len <= 1:
            continue

        deletions = get_deletes_2(word) if (word_id < distance2_rank_cutoff and word_len >= 4) else get_deletes_1(word)
        for del_key in deletions:
            if not del_key:
                continue
            bucket = deletes_map.get(del_key)
            if bucket is None:
                deletes_map[del_key] = [word_id]
            elif len(bucket) < max_candidates_per_delete:
                bucket.append(word_id)

    print(f"Generated {len(deletes_map):,} unique deletion keys")

    if legacy_json_path:
        os.makedirs(os.path.dirname(legacy_json_path), exist_ok=True)
        with open(legacy_json_path, "w", encoding="utf-8") as f:
            json.dump({"words": sorted_words, "deletes": deletes_map}, f, separators=(",", ":"))

    binary_bytes = pack_spfx_binary(sorted_words, word_freq_map, deletes_map)
    os.makedirs(os.path.dirname(output_bin_path), exist_ok=True)
    with open(output_bin_path, "wb") as f:
        f.write(binary_bytes)

    size_mib = len(binary_bytes) / (1024 * 1024)
    elapsed = time.time() - start_time
    print(f"Saved unified binary index to: {output_bin_path}")
    print(f"File size: {len(binary_bytes):,} bytes ({size_mib:.2f} MiB)")
    print(f"Build completed in {elapsed:.2f} seconds")
    print("=" * 65)
    return output_bin_path


def main() -> None:
    root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    dict_path = os.path.join(root_dir, "data_pipeline", "output", "dictionary.json")
    out_bin_path = os.path.join(root_dir, "data_pipeline", "output", "spacefix_index.bin")
    legacy_json_path = os.path.join(root_dir, "data_pipeline", "output", "symspell_index.json")
    shared_bin_path = os.path.join(root_dir, "src", "shared", "assets", "spacefix_index.bin")

    build_symspell_index(dict_path, out_bin_path, legacy_json_path=legacy_json_path)

    os.makedirs(os.path.dirname(shared_bin_path), exist_ok=True)
    shutil.copy2(out_bin_path, shared_bin_path)
    print(f"Mirrored to shared assets: {shared_bin_path}")

    # Remove retired Phase 1 dual JSON assets from src/shared/assets once unified .bin is mirrored
    for retired in ("dictionary.json", "symspell_index.bin"):
        retired_path = os.path.join(root_dir, "src", "shared", "assets", retired)
        if os.path.exists(retired_path):
            os.remove(retired_path)
            print(f"Retired legacy asset: {retired_path}")


if __name__ == "__main__":
    main()
