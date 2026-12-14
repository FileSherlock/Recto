"""Build web/plugins/wordlist_de_fr/words-de-fr.txt — German (incl. Swiss ss) & French word list.

    python3 tools/dev/words_de_fr_build.py

One lowercase word per line, interleaved by corpus frequency (German and French
top 15,000 screened entries). Each candidate from FrequencyWords (MIT) is
validated against screened Hunspell dictionaries (de_CH_frami / de_DE_frami for
German, Dicollecte fr.dic for French) so OCR fragments ("nd", "ux", "ve", "öf"),
abbreviations, web junk ("www", "http", "pdf") and non-Latin tokens cannot pass.
Swiss-German "ss" forms of "ß" words ("strasse", "schliessen", "grosse") are
emitted immediately after their "ß" counterpart when not already present.
"""
import os
import re
import urllib.request
from pathlib import Path

DE_FREQ = 'https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2018/de/de_50k.txt'
FR_FREQ = 'https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2018/fr/fr_50k.txt'
DE_CH_DIC = 'https://raw.githubusercontent.com/LibreOffice/dictionaries/master/de/de_CH_frami.dic'
DE_DE_DIC = 'https://raw.githubusercontent.com/LibreOffice/dictionaries/master/de/de_DE_frami.dic'
LOCAL_FR_DIC = Path('/usr/share/hunspell/fr.dic')
REMOTE_FR_DIC = 'https://raw.githubusercontent.com/LibreOffice/dictionaries/master/fr_FR/fr.dic'

OUT = Path(__file__).resolve().parents[2] / 'web' / 'plugins' / 'wordlist_de_fr' / 'words-de-fr.txt'

WORD_RE = re.compile(r'^[a-zäöüßàâæçéèêëîïôœùûüÿ]{2,}$')
KEEP_SINGLE = {'à', 'y'}

# Explicit high-frequency valid 2-letter German & French words; every other
# 2-letter token (canton codes, initials, broken OCR fragments like "nd", "ux",
# "ve", "te", "öf", "qu") is excluded so fragment completion stays intact.
VALID_TWO_LETTER = {
    # German
    'ab', 'am', 'an', 'da', 'du', 'eh', 'ei', 'er', 'es', 'im', 'in', 'ja',
    'je', 'ob', 'so', 'um', 'wo', 'zu',
    # French
    'ai', 'as', 'au', 'ça', 'ce', 'ci', 'de', 'du', 'en', 'es', 'et', 'eu',
    'il', 'la', 'le', 'lu', 'ma', 'me', 'mi', 'ne', 'ni', 'nu', 'on', 'or',
    'ou', 'où', 'pu', 'sa', 'se', 'si', 'su', 'ta', 'tu', 'un', 'va', 'vu',
}

JUNK = {'www', 'http', 'https', 'html', 'htm', 'pdf', 'php', 'jpg', 'png', 'gif', 'org', 'com', 'net', 'xxx'}


def fetch_text(url):
    req = urllib.request.Request(url, headers={'User-Agent': 'recto-words-build/1.0'})
    with urllib.request.urlopen(req, timeout=120) as r:
        raw = r.read()
    for enc in ('utf-8', 'latin-1'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode('utf-8', errors='replace')


def parse_hunspell_lines(text, allow_capitalized_nouns=False):
    valid = set()
    lines = text.splitlines()
    for idx, line in enumerate(lines):
        if idx == 0 and line.strip().isdigit():
            continue
        s = line.strip()
        if not s or s.startswith('#') or s.startswith('\t'):
            continue
        stem = s.split('/')[0].split('\t')[0].strip()
        if not stem:
            continue
        # Reject all-caps acronyms ("AG", "CH", "ND", "PDF")
        if len(stem) >= 2 and stem == stem.upper() and stem != stem.lower():
            continue
        if stem == stem.lower():
            valid.add(stem)
            if 'ß' in stem:
                valid.add(stem.replace('ß', 'ss'))
        elif allow_capitalized_nouns and stem[0].isupper() and stem[1:] == stem[1:].lower():
            low = stem.lower()
            valid.add(low)
            if 'ß' in low:
                valid.add(low.replace('ß', 'ss'))
    return valid


def parse_freq(text):
    ranked = []
    for line in text.splitlines():
        parts = line.strip().split()
        if not parts:
            continue
        ranked.append(parts[0].lower())
    return ranked


def load_fr_dic():
    if LOCAL_FR_DIC.exists():
        return LOCAL_FR_DIC.read_text(encoding='utf-8', errors='replace')
    return fetch_text(REMOTE_FR_DIC)


def main():
    de_valid = parse_hunspell_lines(fetch_text(DE_CH_DIC), allow_capitalized_nouns=True)
    de_valid |= parse_hunspell_lines(fetch_text(DE_DE_DIC), allow_capitalized_nouns=True)
    fr_valid = parse_hunspell_lines(load_fr_dic(), allow_capitalized_nouns=False)

    de_ranked = parse_freq(fetch_text(DE_FREQ))
    fr_ranked = parse_freq(fetch_text(FR_FREQ))

    # Interleave German and French by rank so both languages have top-ranked completions.
    candidates = []
    max_len = max(len(de_ranked), len(fr_ranked))
    for i in range(max_len):
        if i < len(de_ranked):
            candidates.append((de_ranked[i], de_valid))
        if i < len(fr_ranked):
            candidates.append((fr_ranked[i], fr_valid))

    words, seen = [], set()

    def emit(w):
        if w in seen or w in JUNK:
            return
        if len(w) == 1:
            if w not in KEEP_SINGLE:
                return
        elif len(w) == 2:
            if w not in VALID_TWO_LETTER:
                return
        elif not WORD_RE.fullmatch(w):
            return
        seen.add(w)
        words.append(w)

    for w, lexicon in candidates:
        if len(words) >= 16000:
            break
        if w not in lexicon and not (w in KEEP_SINGLE):
            continue
        emit(w)
        if 'ß' in w:
            emit(w.replace('ß', 'ss'))

    # Ensure key Swiss administrative nouns present in de_CH_frami are included
    swiss_admin = [
        'bundesamt', 'departement', 'staatssekretariat', 'bundesrat', 'bundeskanzlei',
        'kanton', 'regierungsrat', 'staatskanzlei', 'gemeinderat', 'verfügung',
        'öffentlichkeitsgesetz', 'transparenzprinzip', 'einsichtsgesuch', 'schwärzung',
        'schwärzungen', 'personendaten', 'amtsgeheimnis', 'rechtsdienst', 'abteilung',
        'sektion', 'direktion', 'verwaltung', 'gesuchsteller', 'stellungnahme',
    ]
    for w in swiss_admin:
        emit(w)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text('\n'.join(words) + '\n', encoding='utf-8')
    print(f'{len(words)} words -> {OUT}')


if __name__ == '__main__':
    main()
