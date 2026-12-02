"""Checks for the parts that need no models: python tests/test_core.py"""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from kairaok import align, download, lyrics

LRC = """[ti:Test]
[00:12.00]Hello from the other side
[00:16.50]I must have called a thousand times
[00:21.00]
[00:30.25]To tell you I'm sorry
"""

def test_lrc():
    lines = lyrics.lines_from_lrc(LRC, 60)
    assert [l["start"] for l in lines] == [12.0, 16.5, 30.25]
    assert lines[1]["end"] == 21.0          # the empty stamp ends the line
    assert len(lines[0]["words"]) == 5
    assert lyrics.is_lrc(LRC) and not lyrics.is_lrc("just\nplain\ntext")

def test_enhanced_lrc():
    lines = lyrics.lines_from_lrc("[00:05.00]<00:05.00>Hey <00:05.80>you <00:06.40>there\n[00:09.00]<00:09.00>x\n[00:12.00]<00:12.00>y", 20)
    assert [w["text"] for w in lines[0]["words"]] == ["Hey", "you", "there"]
    assert lines[0]["words"][1]["start"] == 5.8 and lines[0].get("word_timed")

def test_trim():
    lines = lyrics.lines_from_lrc(LRC, 60)
    notes = [{"start": 12.1, "end": 13.0, "midi": 60}, {"start": 13.1, "end": 14.9, "midi": 62},
             {"start": 16.6, "end": 20.0, "midi": 60}, {"start": 30.3, "end": 32.0, "midi": 64}]
    lyrics.trim_line_ends(lines, notes)
    assert abs(lines[0]["end"] - 15.0) < 0.01, lines[0]["end"]
    assert lines[0]["words"][-1]["end"] <= 15.01

def test_map():
    texts = ["Hello from the other side", "I must have called a thousand times"]
    heard = [dict(text=t, start=s, end=s + 0.3) for t, s in
             [("hello", 12.0), ("from", 12.5), ("the", 12.9), ("side", 14.0),      # missed "other"
              ("I", 16.5), ("must've", 16.8), ("called", 17.5), ("a", 18.0), ("thousand", 18.2), ("times", 19.0)]]
    lines, ratio = align.map_lyrics(texts, heard)
    assert ratio > 0.7
    assert lines[0]["start"] == 12.0 and lines[1]["start"] == 16.5
    other = lines[0]["words"][3]
    assert 13.2 <= other["start"] <= 14.0, other
    flat = [w for l in lines for w in l["words"]]
    assert all(b["start"] >= a["start"] for a, b in zip(flat, flat[1:]))

def test_titles():
    g = download.guess_artist_title
    assert g({"title": "Adele - Hello (Official Music Video)"}) == ("Adele", "Hello")
    assert g({"title": "Queen – Bohemian Rhapsody [Remastered 2011] | HD"}) == ("Queen", "Bohemian Rhapsody")
    assert g({"artist": "Nena, Kim Wilde", "track": "99 Luftballons", "title": "x"}) == ("Nena", "99 Luftballons")
    assert g({"title": "Hello (Lyrics)", "channel": "Adele - Topic"}) == ("Adele", "Hello")

def test_finalize():
    out = lyrics.finalize([{"start": 5, "end": 4, "text": "a b", "words": []},
                           {"start": 1, "end": 2, "text": " ", "words": []}], 10)
    assert len(out) == 1 and out[0]["end"] > out[0]["start"] and len(out[0]["words"]) == 2

def test_text_match():
    r = align.text_match(["Hello from the other side", "I must have called"], "hello from other side i must called".split())
    assert r["expected"] == 9 and abs(r["score"] - 7 / 9) < 0.01, r

def test_reconcile():
    from kairaok import sync
    notes = [{"start": 10.0, "end": 12.0, "midi": 60}, {"start": 12.1, "end": 16.0, "midi": 62},
             {"start": 20.0, "end": 21.0, "midi": 64}]
    lines = [{"start": 10.05, "end": 13.0, "text": "one two three", "words": [
        {"start": 10.05, "end": 11.0, "text": "one"}, {"start": 11.0, "end": 12.05, "text": "two"},
        {"start": 12.05, "end": 13.0, "text": "three"}]}]
    n2, l2 = sync.reconcile(notes, lines, True)
    assert l2[0]["words"][0]["start"] == 10.0 and l2[0]["words"][2]["start"] == 12.1   # snapped to notes
    assert [round(n["start"], 2) for n in n2] == [10.0, 11.0, 12.1], n2                  # split at "two", ad-lib at 20 s dropped
    assert n2[-1]["end"] <= 13.0 + 0.36                                                   # tail trimmed
    assert notes[1]["end"] == 16.0 and lines[0]["words"][0]["start"] == 10.05            # inputs untouched

def test_reconcile_keeps_long_singing_without_lyrics():
    from kairaok import sync
    line = {"start": 10.0, "end": 11.0, "text": "one", "words": [{"start": 10.0, "end": 11.0, "text": "one"}]}
    notes = [{"start": 10.0, "end": 11.0, "midi": 60},
             {"start": 30.0, "end": 30.5, "midi": 62},                       # short ad-lib: dropped
             *[{"start": 50.0 + k, "end": 50.8 + k, "midi": 64} for k in range(6)]]  # 6 s of singing: kept
    out, _ = sync.reconcile(notes, [line], True)
    starts = [n["start"] for n in out]
    assert 30.0 not in starts and starts.count(50.0) == 1 and len([s for s in starts if s >= 50]) == 6, starts
    out, _ = sync.reconcile(notes, [line], True, trim=False)               # lyrics by ear: keep everything
    assert len(out) == len(notes)

def test_place_by_singing():
    from kairaok import sync
    notes = [{"start": 5.0 + k * 0.5, "end": 5.4 + k * 0.5, "midi": 60} for k in range(8)] + \
            [{"start": 20.0 + k * 0.5, "end": 20.4 + k * 0.5, "midi": 60} for k in range(8)]
    lines = sync.place_by_singing(["la la la la", "na na na na"], notes, 60.0)
    assert [round(l["start"], 1) for l in lines] == [5.0, 20.0], lines             # one line per sung phrase
    assert all(l["words"] for l in lines) and lines[0]["end"] <= 9.0

def test_melody_quality():
    import numpy as np
    from kairaok import analysis
    times = np.arange(1000) * 0.0116
    active = np.zeros(1000, bool); active[100:900] = True
    midi = np.full(1000, np.nan); midi[100:900] = 60.0
    voice = analysis.voice_summary(times, midi, active)
    full = [{"start": 100 * 0.0116, "end": 900 * 0.0116, "midi": 72}]           # an octave up: fine
    q = analysis.melody_quality(voice, full)
    assert q["label"] == "good" and q["covered"] > 0.95 and q["fit"] > 0.95 and q["pitched"] == 1.0, q
    half = [{"start": 100 * 0.0116, "end": 500 * 0.0116, "midi": 60}]           # second half missing
    q = analysis.melody_quality(voice, half)
    assert q["label"] == "rough" and 0.45 < q["covered"] < 0.55, q
    wrong = [{"start": 100 * 0.0116, "end": 900 * 0.0116, "midi": 64}]          # wrong pitch everywhere
    assert analysis.melody_quality(voice, wrong)["label"] == "rough"

def _fake_log_probs(frames, n_classes=6, sure=0.9):
    """Model output that hears the given class in each frame (log probabilities)."""
    import numpy as np
    lp = np.full((len(frames), n_classes), np.log((1 - sure) / (n_classes - 1)))
    for t, c in enumerate(frames):
        lp[t, c] = np.log(sure)
    return lp


def test_diction_alignment_and_word_scores():
    from kairaok import diction
    d = {"<pad>": 0, "|": 1, "a": 2, "b": 3, "c": 4, "d": 5}
    words, tokens, owner = diction.tokenize("Ab, (yeah) cd!", d, "|")
    assert words == ["ab", "cd"] and tokens == [2, 3, 1, 4, 5] and owner == [0, 0, -1, 1, 1]
    # frames that clearly say "a b | c d" with pauses: both words perfect
    heard = _fake_log_probs([0, 2, 2, 0, 3, 3, 1, 0, 4, 4, 0, 5, 5, 0])
    pos = diction.align(heard, tokens, 0)
    assert [p for p in pos if p >= 0] == [0, 0, 1, 1, 2, 3, 3, 4, 4]
    got = diction.word_scores(heard, tokens, owner, 0, len(words))
    assert got[0] > -0.01 and got[1] > -0.01, got
    # the second word sung wrong ("a a" instead of "c d"): first stays perfect, second clearly worse
    wrong = _fake_log_probs([0, 2, 2, 0, 3, 3, 1, 0, 2, 2, 0, 2, 2, 0])
    got = diction.word_scores(wrong, tokens, owner, 0, len(words))
    assert got[0] > -0.01 and got[1] < -3, got
    assert diction.align(heard[:3], tokens, 0) is None              # too short for the words
    # a long held "a" with the "b" missing ("la la la"): every letter counts the same,
    # so the missing consonant pulls the word down instead of being outweighed
    held = _fake_log_probs([0] + [2] * 9 + [2, 0, 1, 0, 4, 0, 5, 0])
    got = diction.word_scores(held, tokens, owner, 0, len(words))
    assert got[0] < -1.5, got


def test_diction_check_line_compares_with_the_original(monkeypatch, tmp_path):
    import numpy as np
    from kairaok import diction
    d = {"<pad>": 0, "|": 1, "a": 2, "b": 3, "c": 4, "d": 5}
    model = {"model": None, "type": "torchaudio", "dict": d, "blank": 0, "sep": "|"}
    clear = _fake_log_probs([0, 2, 2, 0, 3, 3, 1, 0, 4, 4, 0, 5, 5, 0])
    mumbled = _fake_log_probs([0, 2, 2, 0, 3, 3, 1, 0, 2, 2, 0, 2, 2, 0])
    monkeypatch.setattr(diction, "_model", lambda lang: model)
    monkeypatch.setattr(diction, "_original", lambda song_dir, s, e: np.ones(diction.SR, np.float32))
    # the original is clear; the singer's recording is marked by its first sample
    monkeypatch.setattr(diction, "_log_probs", lambda m, audio: clear if audio[0] > 0.5 else mumbled)
    monkeypatch.setattr(diction, "_language", lambda song, text: "en")
    diction._ref_cache.clear()
    song = {"id": "x", "lyrics": {"lines": [{"text": "ab cd", "start": 1, "end": 2}]}}
    good = diction.check_line(tmp_path, song, 0, 0.6, 2.6, np.ones(diction.SR, np.float32))
    assert (good["judged"], good["clear"]) == (2, 2), good
    bad = diction.check_line(tmp_path, song, 0, 0.6, 2.6, np.zeros(diction.SR, np.float32))
    assert (bad["judged"], bad["clear"]) == (2, 1), bad
    # where even the original is unclear, the word is not judged
    monkeypatch.setattr(diction, "_log_probs", lambda m, audio: mumbled)
    diction._ref_cache.clear()
    r = diction.check_line(tmp_path, song, 0, 0.6, 2.6, np.ones(diction.SR, np.float32))
    assert r["judged"] == 1 and r["words"][1]["judged"] is False, r


def test_pasted_lyrics_cleanup():
    from kairaok.lyrics import plain_to_texts
    text = """12 ContributorsSummer of My Life Lyrics
[Songtext zu „Summer of My Life“]

[Intro: Ezhel]
Oh, KOAL, SLS, ja
[İyi kafam her zaman, always, immer](https://genius.com/17856765/x/Iyi-kafam) (Ja)
You might also like
[BLUE](https://genius.com/Billie-eilish-blue-lyrics)
[denshi](https://ads.genius.app/v/c?t=abc)
[Hook: Yung Kafa & Gringo]
Lenk' die Yacht auf dem Bosporus (Auf dem Bosporus)
I write these lyrics
Last line [?] here
3Embed"""
    assert plain_to_texts(text) == [
        "Oh, KOAL, SLS, ja",
        "İyi kafam her zaman, always, immer (Ja)",
        "Lenk' die Yacht auf dem Bosporus (Auf dem Bosporus)",
        "I write these lyrics",
        "Last line here",
    ], plain_to_texts(text)
    assert plain_to_texts("[Chorus]\nla la\n(Verse 2)\nhey") == ["la la", "hey"]

if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn(); print("ok", name)
