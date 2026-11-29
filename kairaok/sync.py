"""Bring the melody notes and the timed lyrics in line with each other.

The notes come from the audio (loudness, pitch, syllable onsets), the word times
from lyric alignment. Each has its own small errors. Since both describe the
same singing, they are reconciled here so that what you read and what you see
on the note highway agree:

  1. words are pulled onto the nearest note start (the audio knows the rhythm best)
  2. a note that runs across a word boundary is split there
  3. short bits of singing outside any lyric line are removed (echoes, ad-libs,
     bleed); longer sung stretches stay even without lyrics, because then the
     lyrics are more likely missing than the singing is wrong
  4. the last note of a line may not ring on long after the line's last word
"""

from __future__ import annotations

import bisect
import copy
import re

SNAP_WORD = 0.12        # a word start moves at most this far to meet a note start
SNAP_LINE_ONLY = 0.20   # same, when words were only estimated from line timing
LINE_PAD_BEFORE = 0.30  # notes may start this much before a line ...
LINE_PAD_AFTER = 0.35   # ... and end this much after it
MIN_NOTE = 0.07
KEEP_UNLYRIC = 2.5      # sung stretches outside the lyrics at least this long are kept
STRETCH_GAP = 1.0       # notes closer than this belong to the same stretch


def _snap_words(lines: list[dict], notes: list[dict], tol: float) -> None:
    starts = sorted(n["start"] for n in notes)
    if not starts:
        return
    prev_start = -1.0
    for line in lines:
        words = line["words"]
        for k, w in enumerate(words):
            i = bisect.bisect_left(starts, w["start"])
            best = None
            for j in (i - 1, i):
                if 0 <= j < len(starts) and abs(starts[j] - w["start"]) <= tol:
                    if best is None or abs(starts[j] - w["start"]) < abs(best - w["start"]):
                        best = starts[j]
            if best is not None and best > prev_start + 0.02:
                nxt = words[k + 1]["start"] if k + 1 < len(words) else None
                if nxt is None or best < nxt - 0.02:
                    w["start"] = best
            prev_start = w["start"]
        for k, w in enumerate(words):              # keep ends consistent
            if k + 1 < len(words):
                w["end"] = max(w["start"] + 0.02, min(w["end"], words[k + 1]["start"]))
                if words[k + 1]["start"] - w["end"] < 0.12:
                    w["end"] = words[k + 1]["start"]
            else:
                w["end"] = max(w["start"] + 0.05, w["end"])
        if words:
            line["start"] = words[0]["start"]
            line["end"] = max(line["start"] + 0.2, words[-1]["end"])


def _split_at_words(notes: list[dict], lines: list[dict]) -> list[dict]:
    cuts = sorted(w["start"] for line in lines for w in line["words"])
    out = []
    for n in notes:
        lo = bisect.bisect_right(cuts, n["start"] + 0.10)
        hi = bisect.bisect_left(cuts, n["end"] - 0.10)
        a = n["start"]
        for c in cuts[lo:hi]:
            if c - a < 0.10:
                continue
            out.append(dict(n, start=a, end=round(c - 0.02, 3)))
            a = c
        out.append(dict(n, start=a))
    return out


def _fit_to_lines(notes: list[dict], lines: list[dict]) -> list[dict]:
    spans = [(l["start"] - LINE_PAD_BEFORE, l["end"] + LINE_PAD_AFTER) for l in lines]
    merged: list[list[float]] = []
    for a, b in sorted(spans):
        if merged and a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    placed = []                                     # (note, span it falls into or None)
    for n in notes:
        best = None
        for a, b in merged:
            ov = min(n["end"], b) - max(n["start"], a)
            if ov > 0 and (best is None or ov > best[0]):
                best = (ov, a, b)
        placed.append((n, best))

    # sung where there are no words: keep it if it is a real stretch of singing
    groups: list[list[int]] = []
    for i, (n, best) in enumerate(placed):
        if best is not None:
            continue
        if groups and groups[-1][-1] == i - 1 and n["start"] - placed[i - 1][0]["end"] < STRETCH_GAP:
            groups[-1].append(i)
        else:
            groups.append([i])
    keep_outside = {i for g in groups
                    if placed[g[-1]][0]["end"] - placed[g[0]][0]["start"] >= KEEP_UNLYRIC for i in g}

    out = []
    for i, (n, best) in enumerate(placed):
        if best is None:
            if i in keep_outside:
                out.append(dict(n))
            continue
        _, a, b = best
        s, e = max(n["start"], a), min(n["end"], b)
        if e - s >= MIN_NOTE:
            out.append(dict(n, start=round(s, 3), end=round(e, 3)))
    return out


def reconcile(notes: list[dict], lines: list[dict], word_level: bool,
              trim: bool = True) -> tuple[list[dict], list[dict]]:
    """Return (notes, lines) adjusted to agree with each other. Inputs are not modified.

    trim=False: never remove notes because of the lyrics (for lyrics that were
    only written down by ear, which often miss whole passages).
    """
    notes = [dict(n) for n in notes]
    lines = copy.deepcopy(lines)
    if not notes or not lines:
        return notes, lines

    _snap_words(lines, notes, SNAP_WORD if word_level else SNAP_LINE_ONLY)
    if word_level:
        # only trust the lyric timing enough to reshape notes when it is word-exact
        notes = _split_at_words(notes, lines)
        if trim:
            notes = _fit_to_lines(notes, lines)
    notes = [n for n in notes if n["end"] - n["start"] >= MIN_NOTE]
    notes.sort(key=lambda n: n["start"])
    return notes, lines


# ---------------------------------------------------------- rough placement

_VOWELS = re.compile(r"[aeiouyäöüáéíóúàèìòùâêîôûıœæåøãõ]+", re.IGNORECASE)


def _weight(text: str) -> float:
    """Roughly how long a line takes to sing: its syllables (vowel groups)."""
    syl = len(_VOWELS.findall(text))
    return max(syl, len(text.split()), 1)


def place_by_singing(texts: list[str], notes: list[dict], duration: float,
                     phrase_gap: float = 0.8) -> list[dict]:
    """Spread lyric lines over the passages where someone sings.

    Used when the text cannot be matched word by word (e.g. a song in several
    languages). The sung passages come from the melody notes; each line gets a
    share of the total singing time by its number of syllables, and a line start
    that lands close to the start of a sung phrase moves onto it.
    """
    from .lyrics import spread_words

    phrases: list[list[float]] = []
    for n in sorted(notes, key=lambda n: n["start"]):
        if phrases and n["start"] - phrases[-1][1] < phrase_gap:
            phrases[-1][1] = max(phrases[-1][1], n["end"])
        else:
            phrases.append([n["start"], n["end"]])
    if not phrases:
        phrases = [[duration * 0.05, duration * 0.95]]
    total = sum(b - a for a, b in phrases)

    def at(clock: float, is_end: bool = False) -> float:   # singing time -> song time
        for a, b in phrases:
            if clock < b - a - 1e-6 or (is_end and clock <= b - a + 1e-6):
                return a + clock
            clock -= b - a
        return phrases[-1][1]

    weights = [_weight(t) for t in texts]
    wsum = sum(weights)
    starts_of_phrases = [a for a, _ in phrases]
    lines, done = [], 0.0
    for text, w in zip(texts, weights):
        c0, c1 = total * done / wsum, total * (done + w) / wsum
        done += w
        start, end = at(c0), at(c1, is_end=True)
        i = bisect.bisect_left(starts_of_phrases, start)
        near = [p for p in starts_of_phrases[max(0, i - 1):i + 1] if abs(p - start) < 0.8]
        if near:
            start = min(near, key=lambda p: abs(p - start))
        if lines and start < lines[-1]["end"]:
            start = lines[-1]["end"]
        end = max(end, start + 0.4)
        lines.append(spread_words({"start": round(start, 3), "end": round(end, 3), "text": text}))
    return lines
