"""Lyrics check: how clearly each expected word was sung.

For one lyric line, a speech model (the wav2vec2 model WhisperX uses to time
lyrics, for the line's language) listens to the singer's recording and gives,
every 20 ms, a probability for each letter sound. The expected words are laid
onto the recording with the best fitting alignment, and every word gets a
"goodness of pronunciation": for each of its letters, the average over that
letter's frames of how far the expected letter's log probability is below the
most likely one (0 = exactly what the model hears, more negative = something
else explains the sound better); then the average over the letters. Every
letter counts the same, however long it is held, so a stretched "a" cannot
make up for missing consonants (which is how "la la la" got through before).

The same is done for the original singer's vocal track at the same moment.
A word counts as clearly sung if the singer comes close to the original. Words
the model cannot hear clearly even in the original (stretched notes, effects,
very fast rap) are not judged, so they can neither help nor hurt.
"""

from __future__ import annotations

import os
import re
import threading
import unicodedata
from collections import OrderedDict
from pathlib import Path
from typing import Optional

import numpy as np

SR = 16000
REF_MIN = -2.0          # the original must be at least this clear for a word to be judged
MARGIN = 0.75           # a word is clear if the singer is at most this much less clear than the original
FLOOR = -1.5            # ... and at least this clear in absolute terms
# Tuned on one song sung three ways (properly / "na na na" / humming), which
# these settings score 86% / 11% / 12%; the earlier 1.0 and no floor gave 88% / 24% / 35%.
MAX_MODELS = 2          # speech models kept in memory (one per language)

_lock = threading.Lock()                          # one check at a time; the models are not thread-safe
_models: "OrderedDict[str, dict]" = OrderedDict()
_vocals: dict = {"path": None, "audio": None}     # the original vocal track of the current song, 16 kHz
_ref_cache: "OrderedDict[tuple, list]" = OrderedDict()
_lang_cache: dict = {}

# KAIRAOK_LYRICS_LOG=1 ./run.sh writes the raw per-word values (no audio) to
# library/<song>/lyrics-check.jsonl, for tuning REF_MIN and MARGIN.
LOG = os.environ.get("KAIRAOK_LYRICS_LOG", "") not in ("", "0")


def _log(song_dir: Path, record: dict) -> None:
    import json
    import time

    try:
        with open(Path(song_dir) / "lyrics-check.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({"time": round(time.time()), **record}, ensure_ascii=False) + "\n")
    except OSError:
        pass


def available() -> bool:
    try:
        import whisperx  # noqa: F401
        return True
    except Exception:
        return False


# ----------------------------------------------------------------- model

def _model(lang: str) -> dict:
    if lang in _models:
        _models.move_to_end(lang)
        return _models[lang]
    import torch
    import whisperx

    torch.set_num_threads(2)                        # leave the other cores to the music playing in the browser
    model, meta = whisperx.load_align_model(language_code=lang, device="cpu")
    dictionary = {str(c).lower(): i for c, i in meta["dictionary"].items()}
    blank = next((dictionary[p] for p in ("[pad]", "<pad>") if p in dictionary), 0)
    sep = "|" if "|" in dictionary else (" " if " " in dictionary else None)
    entry = {"model": model, "type": meta.get("type", "torchaudio"), "dict": dictionary,
             "blank": blank, "sep": sep}
    _models[lang] = entry
    while len(_models) > MAX_MODELS:
        _models.popitem(last=False)
    return entry


def _log_probs(m: dict, audio: np.ndarray) -> np.ndarray:
    import torch

    with torch.inference_mode():
        x = torch.from_numpy(np.ascontiguousarray(audio, dtype=np.float32)).unsqueeze(0)
        if m["type"] == "torchaudio":
            em, _ = m["model"](x)
        else:
            em = m["model"](x).logits
        return torch.log_softmax(em, dim=-1)[0].cpu().numpy().astype(np.float64)


# ------------------------------------------------------------- the words

_WORD = re.compile(r"[\w']+", re.UNICODE)


def tokenize(text: str, dictionary: dict, sep: Optional[str]) -> tuple[list[str], list[int], list[int]]:
    """Expected letters of a line. Returns (words, token ids, word index per token).
    Letters the model does not know (digits, symbols) are left out; a word with
    no known letters gets no tokens and is not judged."""
    text = unicodedata.normalize("NFC", text.lower())
    text = re.sub(r"\([^)]*\)", " ", text)             # (ad-libs in brackets) are often not sung by the lead
    words = _WORD.findall(text)
    tokens, owner = [], []
    for wi, w in enumerate(words):
        ids = [dictionary[c] for c in w if c in dictionary]
        if not ids:
            continue
        if tokens and sep is not None:
            tokens.append(dictionary[sep])
            owner.append(-1)
        tokens += ids
        owner += [wi] * len(ids)
    return words, tokens, owner


def align(logp: np.ndarray, tokens: list[int], blank: int) -> Optional[np.ndarray]:
    """Best CTC alignment of the tokens onto the frames (Viterbi). Returns for
    every frame the token position it belongs to, or -1 for a blank frame."""
    T, L = logp.shape[0], len(tokens)
    if L == 0 or T < L:
        return None
    ext = [blank]
    for t in tokens:
        ext += [t, blank]
    S = len(ext)
    ext = np.array(ext)
    can_skip = np.zeros(S, dtype=bool)                  # s-2 -> s allowed: a token after a different token
    for s in range(2, S):
        can_skip[s] = ext[s] != blank and ext[s] != ext[s - 2]
    NEG = -1e18
    dp = np.full(S, NEG)
    dp[0] = logp[0, ext[0]]
    dp[1] = logp[0, ext[1]]
    back = np.zeros((T, S), dtype=np.int8)              # 0 stay, 1 from s-1, 2 from s-2
    for t in range(1, T):
        stay = dp
        one = np.concatenate(([NEG], dp[:-1]))
        two = np.where(can_skip, np.concatenate(([NEG, NEG], dp[:-2])), NEG)
        best = np.maximum(stay, np.maximum(one, two))
        back[t] = np.where(best == stay, 0, np.where(best == one, 1, 2))
        dp = best + logp[t, ext]
    s = S - 1 if dp[S - 1] >= dp[S - 2] else S - 2
    if dp[s] <= NEG / 2:
        return None
    path = np.empty(T, dtype=int)
    for t in range(T - 1, -1, -1):
        path[t] = s
        s -= back[t, s]
    return np.where(path % 2 == 1, (path - 1) // 2, -1)  # odd states are tokens


def word_scores(logp: np.ndarray, tokens: list[int], owner: list[int], blank: int,
                n_words: int) -> list[Optional[float]]:
    """Goodness of pronunciation per word (None: word has no tokens)."""
    pos = align(logp, tokens, blank)
    out: list[Optional[float]] = [None] * n_words
    if pos is None:
        return out
    best = logp.max(axis=1)
    letters: dict[int, list[float]] = {}            # token position -> its frames' scores
    for t, p in enumerate(pos):
        if p >= 0 and owner[p] >= 0:
            letters.setdefault(int(p), []).append(logp[t, tokens[p]] - best[t])
    per_word: dict[int, list[float]] = {}
    for p, vals in letters.items():
        per_word.setdefault(owner[p], []).append(float(np.mean(vals)))
    for w, vals in per_word.items():
        out[w] = float(np.mean(vals))
    return out


# ----------------------------------------------------------- one line

def _language(song: dict, text: str) -> Optional[str]:
    """The line's language: the song's, or the second most common one in its lyrics."""
    from . import align as whisper_align

    sid = song.get("id")
    if sid not in _lang_cache:
        langs = whisper_align.text_languages([l["text"] for l in song["lyrics"]["lines"]])
        main = song["lyrics"].get("language") or (langs[0] if langs else None)
        _lang_cache[sid] = [main] + [l for l in langs if l != main][:1]
    langs = _lang_cache[sid]
    if len(langs) > 1 and len(text.split()) >= 3:
        try:
            from langdetect import detect

            guess = detect(text).split("-")[0]
            if guess in langs:
                return guess
        except Exception:
            pass
    return langs[0]


def _original(song_dir: Path, start: float, end: float) -> np.ndarray:
    path = song_dir / "vocals.flac"
    if _vocals["path"] != path:
        import soundfile as sf
        from scipy.signal import resample_poly

        audio, sr = sf.read(str(path), dtype="float32", always_2d=True)
        audio = audio.mean(axis=1)
        g = np.gcd(int(sr), SR)
        _vocals.update(path=path, audio=resample_poly(audio, SR // g, int(sr) // g).astype(np.float32))
    a = _vocals["audio"]
    i, j = max(0, int(start * SR)), max(0, int(end * SR))
    return a[i:j]


def check_line(song_dir: Path, song: dict, idx: int, start: float, end: float,
               sung: np.ndarray) -> dict:
    """Judge one line. `sung`: the singer's recording of the window [start, end]
    (song time, seconds) at 16 kHz."""
    lines = song["lyrics"]["lines"]
    if not 0 <= idx < len(lines):
        return {"judged": 0, "clear": 0, "words": []}
    text = lines[idx]["text"]
    lang = _language(song, text)
    if not lang:
        return {"judged": 0, "clear": 0, "words": []}
    with _lock:
        try:
            m = _model(lang)
        except Exception:
            if lang == _lang_cache.get(song.get("id"), [lang])[0]:
                raise                               # no model for the song's language: no check at all
            return {"judged": 0, "clear": 0, "words": []}   # a line in another language: skip it
        words, tokens, owner = tokenize(text, m["dict"], m["sep"])
        key = (str(song_dir), idx, round(start, 2), round(end, 2), lang)
        ref = _ref_cache.get(key)
        if ref is None:
            original = _original(song_dir, start, end)
            ref = word_scores(_log_probs(m, original), tokens, owner, m["blank"], len(words)) \
                if len(original) > SR // 4 else [None] * len(words)
            _ref_cache[key] = ref
            while len(_ref_cache) > 400:
                _ref_cache.popitem(last=False)
        n = min(len(sung), int((end - start) * SR) + SR)
        got = word_scores(_log_probs(m, sung[:n]), tokens, owner, m["blank"], len(words)) \
            if n > SR // 4 else [None] * len(words)
    if LOG:
        _log(song_dir, {"line": idx, "language": lang, "words": words,
                        "original": [None if v is None else round(v, 3) for v in ref],
                        "sung": [None if v is None else round(v, 3) for v in got]})
    result = []
    for w, r, g in zip(words, ref, got):
        judged = r is not None and r >= REF_MIN
        clear = judged and g is not None and g >= r - MARGIN and g >= FLOOR
        result.append({"text": w, "judged": judged, "clear": bool(clear)})
    return {"judged": sum(w["judged"] for w in result), "clear": sum(w["clear"] for w in result),
            "words": result, "language": lang}
