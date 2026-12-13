"""
Dictionary Compiler for SpaceFix (Phase 3A Overhaul)
Combines SCOWL common/proper-name/abbreviation/upper wordlists, Norvig Web 1T
attestation, modern slang/brands/weekdays/months/Indian English, and contractions.
Filters out possessive `'s`/`s'` bloat, obscure `freq = 500` filler, and web typos.
"""

import os
import json
import re

# Explicit denylist of common web-crawl misspellings that appear in Google Web 1T
TYPO_DENYLIST = frozenset({
    "teh", "hte", "adn", "taht", "recieve", "seperate", "definately", "occured",
    "untill", "febuary", "wierd", "wrok", "speling", "mispel", "embaras",
    "tounge", "tommorow", "acheive", "arguement", "calender", "commited",
    "existance", "foriegn", "goverment", "independant", "knowlege", "maintainance",
    "neccessary", "occassion", "perseverence", "posession", "privelege",
    "recomend", "rythm", "succesful", "truely", "writting", "beleive",
    "accomodate", "adress", "alot", "begining", "benifit", "buisness",
    "dissapoint", "embarass", "enviromental", "grammer", "harrass", "imediately",
    "incidently", "millenium", "miniscule", "noticable", "occurence", "publically",
    "refered", "relevent", "sucess", "suprise",
})

# True English contractions retained in dictionary.json when pruning `'s` possessives
ALLOWED_CONTRACTIONS = frozenset({
    "it's", "that's", "let's", "what's", "who's", "where's", "how's",
    "there's", "here's", "he's", "she's", "we're", "don't", "can't",
    "won't", "didn't", "doesn't", "isn't", "aren't", "wasn't", "weren't",
    "hasn't", "haven't", "hadn't", "couldn't", "shouldn't", "wouldn't",
    "ain't", "i'm", "i've", "i'll", "you're", "you've", "you'll", "you'd",
    "they're", "they've", "they'll", "they'd", "we've", "could've",
    "should've", "would've", "y'all", "everyone's", "someone's",
})


def load_scowl_partitions(scowl_dir: str) -> tuple[set[str], set[str]]:
    """Loads all valid SCOWL words plus the core common-word subset (levels <= 35)."""
    valid_words = set()
    core_common_words = set()
    for filename in sorted(os.listdir(scowl_dir)):
        filepath = os.path.join(scowl_dir, filename)
        if not os.path.isfile(filepath):
            continue
        is_common_pack = filename.startswith(("english-words.", "american-words.", "british-words."))
        try:
            level = int(filename.rsplit(".", 1)[1])
        except (IndexError, ValueError):
            level = 99

        with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                word = line.strip().lower()
                # Keep pure letters and words with single apostrophe
                if re.match(r"^[a-z]+('[a-z]+)?$", word):
                    valid_words.add(word)
                    if is_common_pack and level <= 35:
                        core_common_words.add(word)
    return valid_words, core_common_words


def load_scowl_words(scowl_dir: str) -> set[str]:
    """Loads all unique valid words from SCOWL wordlists."""
    valid_words, _ = load_scowl_partitions(scowl_dir)
    return valid_words


def load_frequency_table(freq_file: str) -> dict[str, int]:
    """Loads word frequencies from Peter Norvig's count_1w.txt."""
    freqs = {}
    with open(freq_file, "r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            parts = line.strip().split("\t")
            if len(parts) == 2:
                word = parts[0].strip().lower()
                try:
                    count = int(parts[1])
                    freqs[word] = count
                except ValueError:
                    continue
    return freqs


def load_slang_words(slang_file: str) -> set[str]:
    """Loads curated modern internet slang and tech terms."""
    slang = set()
    if os.path.exists(slang_file):
        with open(slang_file, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip().lower()
                if line and not line.startswith("#"):
                    slang.add(line)
    return slang


def load_contractions(contractions_file: str) -> dict[str, str]:
    """Loads unpunctuated to punctuated contraction mappings."""
    if os.path.exists(contractions_file):
        with open(contractions_file, "r", encoding="utf-8") as f:
            return json.load(f)
    return {}


def build_curated_dictionary(
    scowl_dir: str,
    freq_file: str,
    slang_file: str,
    contractions_file: str,
    names_indian_file: str = "",
    names_deities_file: str = "",
    names_global_file: str = "",
    target_vocab_size: int = 85000
) -> dict[str, int]:
    """Merges all sources into a balanced, Web 1T-attested, verified vocabulary."""
    print("Loading SCOWL words (common, proper-names, abbreviations & upper)...")
    scowl_words, core_common_words = load_scowl_partitions(scowl_dir)
    print(f"  SCOWL words loaded: {len(scowl_words):,} (core <=35: {len(core_common_words):,})")

    print("Loading Google Web 1T frequency counts...")
    freq_table = load_frequency_table(freq_file)
    print(f"  Web 1T words loaded: {len(freq_table):,}")

    print("Loading slang, contractions, Indian names, deities, and global names...")
    slang_words = load_slang_words(slang_file)
    contractions = load_contractions(contractions_file)
    indian_names = load_slang_words(names_indian_file) if names_indian_file else set()
    deity_names = load_slang_words(names_deities_file) if names_deities_file else set()
    global_names = load_slang_words(names_global_file) if names_global_file else set()
    print(f"  Slang entries: {len(slang_words):,}")
    print(f"  Contraction entries: {len(contractions):,}")
    print(f"  Indian names entries: {len(indian_names):,}")
    print(f"  Deity names entries: {len(deity_names):,}")
    print(f"  Global short names entries: {len(global_names):,}")

    single_letters_permitted = {"a", "i"}
    allowed_contractions = set(ALLOWED_CONTRACTIONS) | {v.lower() for v in contractions.values()}
    default_rare_freq = 500
    rare_fallback_words = {"desiccate"}

    def is_eligible(word: str) -> bool:
        if not word or word in TYPO_DENYLIST:
            return False
        if len(word) == 1 and word not in single_letters_permitted:
            return False
        if (word.endswith("'s") or word.endswith("s'")) and word not in allowed_contractions:
            return False
        return True

    # 1. Include SCOWL words attested in Web 1T, plus core <=35 SCOWL words with floor freq=500
    scored_scowl = []
    for word in scowl_words:
        if not is_eligible(word):
            continue
        if word in freq_table:
            scored_scowl.append((word, freq_table[word]))
        elif word in core_common_words:
            scored_scowl.append((word, default_rare_freq))

    scored_scowl.sort(key=lambda x: (-x[1], x[0]))

    final_dict = {}
    for word, count in scored_scowl[:target_vocab_size]:
        final_dict[word] = count

    # 2. Guarantee curated lists (default freq only when missing from Web 1T)
    curated_groups = [
        (slang_words, 5_000_000),
        (indian_names, 5_000_000),
        (deity_names, 10_000_000),
        (global_names, 5_000_000),
    ]
    for group, fallback_freq in curated_groups:
        for word in sorted(group):
            if not is_eligible(word):
                continue
            if word not in final_dict:
                base_freq = default_rare_freq if word in rare_fallback_words else fallback_freq
                final_dict[word] = freq_table.get(word, base_freq)

    # 3. Include punctuated real contractions (canonical lowercase)
    for unpunctuated, punctuated in contractions.items():
        p_lower = punctuated.lower()
        if is_eligible(p_lower):
            final_dict[p_lower] = freq_table.get(unpunctuated, 10_000_000)
    for c_word in sorted(allowed_contractions):
        if c_word not in final_dict and is_eligible(c_word):
            final_dict[c_word] = freq_table.get(c_word.replace("'", ""), 10_000_000)

    print(f"\nFinal curated dictionary size: {len(final_dict):,} words")
    return final_dict


def main():
    root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    scowl_dir = os.path.join(root_dir, "data_pipeline", "raw_wordlists", "scowl")
    freq_file = os.path.join(root_dir, "data_pipeline", "raw_wordlists", "frequency", "count_1w.txt")
    slang_file = os.path.join(root_dir, "data_pipeline", "raw_wordlists", "slang.txt")
    names_indian_file = os.path.join(root_dir, "data_pipeline", "raw_wordlists", "names_indian.txt")
    names_deities_file = os.path.join(root_dir, "data_pipeline", "raw_wordlists", "names_deities.txt")
    names_global_file = os.path.join(root_dir, "data_pipeline", "raw_wordlists", "names_global.txt")
    contractions_file = os.path.join(root_dir, "data_pipeline", "raw_wordlists", "contractions.json")

    output_dir = os.path.join(root_dir, "data_pipeline", "output")
    os.makedirs(output_dir, exist_ok=True)

    dictionary = build_curated_dictionary(
        scowl_dir, freq_file, slang_file, contractions_file,
        names_indian_file=names_indian_file,
        names_deities_file=names_deities_file,
        names_global_file=names_global_file
    )

    output_path = os.path.join(output_dir, "dictionary.json")
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(dictionary, f, separators=(",", ":"))

    size_mb = os.path.getsize(output_path) / (1024 * 1024)
    print(f"Dictionary saved to {output_path} ({size_mb:.2f} MB)")
    print("Run data_pipeline/scripts/build_symspell_index.py to compile unified spacefix_index.bin for src/shared/assets/.")

if __name__ == "__main__":
    main()
