"""
Stage 1 & Phase 2 Data Pipeline Automated Test Suite
Verifies Dictionary, SymSpell JSON baseline, and unified SPFX binary index invariants.
"""

import json
import os
import struct
import pytest

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
DICT_PATH = os.path.join(ROOT_DIR, "data_pipeline", "output", "dictionary.json")
INDEX_PATH = os.path.join(ROOT_DIR, "data_pipeline", "output", "symspell_index.json")
BIN_PATH = os.path.join(ROOT_DIR, "data_pipeline", "output", "spacefix_index.bin")
EXT_BIN_PATH = os.path.join(ROOT_DIR, "src", "shared", "assets", "spacefix_index.bin")
SHARED_ASSETS_DIR = os.path.join(ROOT_DIR, "src", "shared", "assets")


@pytest.fixture(scope="module")
def dictionary_data():
    assert os.path.exists(DICT_PATH), f"Dictionary file missing: {DICT_PATH}"
    with open(DICT_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


@pytest.fixture(scope="module")
def index_data():
    assert os.path.exists(INDEX_PATH), f"Index file missing: {INDEX_PATH}"
    with open(INDEX_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def test_dictionary_vocabulary_bounds(dictionary_data):
    """Test that pruned Web 1T-attested vocabulary stays within 60k-95k bounds."""
    total_words = len(dictionary_data)
    assert 60000 <= total_words <= 95000, f"Vocabulary size {total_words} out of bounds!"


def test_dictionary_file_size():
    """Test that source dictionary.json does not exceed 2.5 MB."""
    size_mb = os.path.getsize(DICT_PATH) / (1024 * 1024)
    assert size_mb < 2.5, f"Dictionary file size too large: {size_mb:.2f} MB"


def test_classic_typos_not_in_dictionary(dictionary_data):
    """Ensure typos have not poisoned the valid dictionary."""
    poison_list = [
        "teh", "hte", "adn", "taht", "wrok", "speling", "definately", "recieved",
        "wierd", "seperate", "untill", "febuary", "occured", "mispel", "embaras",
        "tounge", "tommorow"
    ]
    for typo in poison_list:
        assert typo not in dictionary_data, f"Typo '{typo}' was mistakenly included as a valid word!"


def test_essential_vocabulary_present(dictionary_data):
    """Verify core everyday vocabulary, proper nouns, weekdays, months, and brands are present."""
    essential = [
        "the", "work", "hello", "spelling", "definitely", "received", "doing", "weather", "whether",
        "geneva", "february", "misspell", "desiccate",
        "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
        "january", "march", "april", "june", "july", "august", "september", "october", "november", "december",
        "english", "american", "indian", "firefox", "paypal", "ebay", "dvd", "usa", "faq", "etc",
        "lakh", "crore", "prepone"
    ]
    for word in essential:
        assert word in dictionary_data, f"Essential word '{word}' is missing!"


def test_possessive_bloat_pruned(dictionary_data):
    """Ensure generic `'s` / `s'` possessives are stripped (only real contractions retained)."""
    real_contractions = {
        "it's", "that's", "let's", "what's", "who's", "where's", "how's",
        "there's", "here's", "he's", "she's", "everyone's", "someone's"
    }
    possessives = [w for w in dictionary_data if (w.endswith("'s") or w.endswith("s'")) and w not in real_contractions]
    assert len(possessives) == 0, f"Unexpected possessives in dictionary.json: {possessives[:10]}"


def test_slang_and_contractions_present(dictionary_data):
    """Verify modern conversational slang and contractions are present."""
    modern = ["lol", "idk", "btw", "bruh", "gonna", "wanna", "wifi", "frontend", "don't", "can't"]
    for term in modern:
        assert term in dictionary_data, f"Term '{term}' is missing!"


def test_single_letter_words(dictionary_data):
    """Only 'a' and 'i' are permitted as 1-letter words."""
    for word in dictionary_data:
        if len(word) == 1:
            assert word in {"a", "i"}, f"Illegal single letter word: '{word}'"


def test_symspell_index_structure(index_data, dictionary_data):
    """Verify index schema and completeness."""
    assert "words" in index_data
    assert "deletes" in index_data
    assert len(index_data["words"]) == len(dictionary_data)
    assert len(index_data["deletes"]) > 500000


def test_symspell_index_file_size():
    """Verify symspell_index.json baseline stays under 30 MB."""
    size_mb = os.path.getsize(INDEX_PATH) / (1024 * 1024)
    assert size_mb < 30.0


def test_symspell_word_ids_valid(index_data):
    """Verify all word IDs in deletion lists point to valid words."""
    words_len = len(index_data["words"])
    for key in list(index_data["deletes"].keys())[:1000]:
        ids = index_data["deletes"][key]
        assert len(ids) > 0
        for wid in ids:
            assert 0 <= wid < words_len


def test_symspell_deletions_map_correctly(index_data):
    """Verify known deletions map to expected words."""
    words = index_data["words"]
    deletes = index_data["deletes"]
    word_to_id = {w: i for i, w in enumerate(words)}

    assert word_to_id["spelling"] in deletes["speling"]
    assert word_to_id["hello"] in deletes["hllo"]


def test_unified_binary_index_integrity_and_mirroring(dictionary_data):
    """Verify SPFX v2 spacefix_index.bin header alignment, size (< 25 MB), and single-asset src/shared state."""
    assert os.path.exists(BIN_PATH), f"Binary index missing: {BIN_PATH}"
    assert os.path.exists(EXT_BIN_PATH), f"Shared runtime binary index missing: {EXT_BIN_PATH}"
    assert os.path.getsize(BIN_PATH) == os.path.getsize(EXT_BIN_PATH)
    assert os.path.getsize(BIN_PATH) < 25 * 1024 * 1024

    # Dual JSON assets must be retired from src/shared/assets/
    assert not os.path.exists(os.path.join(SHARED_ASSETS_DIR, "dictionary.json"))
    assert not os.path.exists(os.path.join(SHARED_ASSETS_DIR, "symspell_index.bin"))

    with open(EXT_BIN_PATH, "rb") as f:
        header = f.read(64)
    magic, version, flags, word_count, word_cap, del_cap, multi_len, utf8_len, seed, *offsets = struct.unpack("<IHH14I", header)
    assert magic == 0x58465053
    assert version == 2
    assert flags == 0
    assert word_count == len(dictionary_data)
    assert word_cap > 0 and (word_cap & (word_cap - 1)) == 0
    assert del_cap > 0 and (del_cap & (del_cap - 1)) == 0
    assert all((off & 7) == 0 and off >= 64 for off in offsets)
