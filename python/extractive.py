"""Extractive summaries without any AI model.

Reads {"text": "..."} as JSON on stdin and writes
{"sentences": [...], "total": N, "method": "LexRank", "contributions": [...]} on stdout.

LexRank (from the sumy package) scores each sentence by how much it has in
common with the others and returns the most central ones, word for word and
in their original order. Nothing is rephrased.
"""

import json
import re
import sys

from sumy.models.dom import ObjectDocumentModel, Paragraph, Sentence
from sumy.nlp.stemmers import Stemmer
from sumy.summarizers.lex_rank import LexRankSummarizer
from sumy.utils import get_stop_words

# A full stop after one of these does not end a sentence.
ABBREVIATIONS = (
    "et al", "e.g", "i.e", "cf", "vs", "resp", "approx", "ca", "viz", "etc", "al",
    "Fig", "Figs", "Eq", "Eqs", "Eqn", "Sec", "Secs", "Tab", "Ref", "Refs", "Thm", "Lem", "Prop", "Def", "Alg", "App",
    "No", "Nos", "Vol", "pp", "Dr", "Prof", "Mr", "Ms", "Mrs", "St", "Jr", "Sr", "Inc", "Ltd", "Co",
)
DOT = "․"  # stand-in for a full stop that must not split a sentence

_ABBREV_RE = re.compile(r"\b(" + "|".join(re.escape(a) for a in ABBREVIATIONS) + r")\.", re.IGNORECASE)
_INITIAL_RE = re.compile(r"\b([A-Z])\.(?=\s+[A-Z])")
_MATH_RE = re.compile(r"\$[^$]*\$")
_SPLIT_RE = re.compile(r"(?<=[.!?])[\"'”’)\]]*\s+(?=[\"'“‘(\[$]*[A-Z0-9])")
_WORD_RE = re.compile(r"[^\W\d_]{2,}")
MIN_WORDS = 8  # shorter sentences rarely carry a passage's point, yet LexRank favours them


def split_sentences(text):
    """Sentence splitting tuned for papers: abbreviations, initials and inline math stay intact."""
    sentences = []
    for block in re.split(r"\n+", text):
        block = " ".join(block.split())
        if not block:
            continue
        shielded = _MATH_RE.sub(lambda m: m.group(0).replace(".", DOT).replace("!", "ǃ").replace("?", "ʔ"), block)
        shielded = _ABBREV_RE.sub(lambda m: m.group(0).replace(".", DOT), shielded)
        shielded = _INITIAL_RE.sub(lambda m: m.group(1) + DOT, shielded)
        for part in _SPLIT_RE.split(shielded):
            part = part.replace(DOT, ".").replace("ǃ", "!").replace("ʔ", "?").strip()
            if part:
                sentences.append(part)
    return sentences


class PaperTokenizer:
    """The tokenizer sumy asks for; avoids NLTK's downloadable data."""

    language = "english"

    def to_sentences(self, paragraph):
        return tuple(split_sentences(paragraph))

    def to_words(self, sentence):
        # Math contributes TeX command names, not vocabulary: leave it out of the comparison.
        return tuple(_WORD_RE.findall(_MATH_RE.sub(" ", sentence)))


# Sentences in which a paper says what it contributes.
_CONTRIBUTION_RE = re.compile(
    r"\b(contributions?\b"
    r"|we (also |further |first |then )?(propose|introduce|present|show|demonstrate|develop|design|release|provide|achieve|establish|find|prove|derive|evaluate)\b"
    r"|our (main |key |primary |core )?(contributions?|findings?|results?|approach|method|model|framework|analysis) (is|are|shows?|achieves?|outperforms?)\b"
    r"|in this (work|paper|article),? we\b"
    r"|this (work|paper|article) (proposes|introduces|presents|shows|demonstrates|makes)\b)",
    re.IGNORECASE,
)
MAX_CONTRIBUTIONS = 10


def stated_contributions(sentences, already):
    """Sentences that state a contribution, in order and unchanged, skipping ones already chosen."""
    chosen = set(already)
    found = [s for s in sentences if s not in chosen and _CONTRIBUTION_RE.search(s)]
    return found[:MAX_CONTRIBUTIONS]


def how_many(count):
    """Sentences to keep for a selection of `count` sentences."""
    if count <= 7:
        return 2
    if count <= 14:
        return 3
    if count <= 29:
        return 4
    if count <= 59:
        return 5
    return 6


def summarize(text):
    tokenizer = PaperTokenizer()
    everything = split_sentences(text)
    # Headings, labels and stray fragments are not candidates.
    candidates = [s for s in everything if len(tokenizer.to_words(s)) >= MIN_WORDS]
    total = len(candidates)
    if total <= 3:
        # Too short to rank: there is nothing to leave out.
        return {"sentences": candidates or everything, "total": max(total, len(everything)), "method": "none", "contributions": []}

    objects = [Sentence(s, tokenizer) for s in candidates]
    order = {id(obj): i for i, obj in enumerate(objects)}
    summarizer = LexRankSummarizer(Stemmer("english"))
    summarizer.stop_words = get_stop_words("english")
    picked = summarizer(ObjectDocumentModel([Paragraph(objects)]), how_many(total))
    indexes = sorted(order[id(obj)] for obj in picked)
    sentences = [candidates[i] for i in indexes]
    # Ranking by centrality tends to skip the sentences that say what the paper adds; list those too.
    return {"sentences": sentences, "total": total, "method": "LexRank", "contributions": stated_contributions(candidates, sentences)}


def main():
    request = json.load(sys.stdin)
    json.dump(summarize(str(request.get("text", ""))), sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
