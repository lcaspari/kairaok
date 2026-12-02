// Songbook (library + add a song, search, top 10), the tournament panel,
// and routing between songbook and stage.

import * as stage from "./stage.js";
import * as cup from "./tournament.js";
import { describe as describeMelody } from "./quality.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

let songs = [];
let pollTimer = 0;

// ------------------------------------------------------------------ routing

async function route() {
  const m = location.hash.match(/^#\/(sing|match)\/([0-9a-f]{10})$/);
  $("home").hidden = !!m;
  $("stage").hidden = !m;
  if (!m) {
    stage.close();
    refresh();
    cup.load();
    return;
  }
  clearTimeout(pollTimer);
  if (m[1] === "match") {
    await cup.load();
    const duet = cup.current();
    if (duet) {
      cup.setPicking(false);
      $("search").value = "";                       // the next pair starts from the whole songbook
      stage.open(m[2], {
        players: [duet.a, duet.b],
        onResult: (r) => cup.record(duet.id, { song: m[2], title: r.title, scores: r.scores }),
      });
      return;
    }
  }
  stage.open(m[2]);
}
window.addEventListener("hashchange", route);

// ----------------------------------------------------------------- songbook

async function refresh() {
  clearTimeout(pollTimer);
  try {
    songs = await (await fetch("/api/songs")).json();
  } catch {
    return;                                         // server is restarting: keep what we have
  }
  render();
  if (songs.some((s) => s.status === "processing" || s.status === "queued") && !$("home").hidden) {
    pollTimer = setTimeout(refresh, 1500);
  }
}

// Case and accents do not matter: "beyonce" finds "Beyoncé".
const fold = (x) => (x || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const singHref = (id) => (cup.isPicking() ? `#/match/${id}` : `#/sing/${id}`);

function render() {
  renderTop();
  renderPicking();
  const list = $("song-list");
  list.textContent = "";
  $("empty").hidden = songs.length > 0;
  const words = fold($("search").value).split(/\s+/).filter(Boolean);
  const shown = songs.filter((s) => {
    const hay = fold(`${s.title} ${s.artist} ${s.youtube_title || ""}`);
    return words.every((w) => hay.includes(w));
  });
  $("no-match").hidden = !songs.length || shown.length > 0;
  $("no-match").textContent = `No song matches “${$("search").value.trim()}”.`;
  shown.forEach((s) => {
    const i = songs.indexOf(s);
    const row = el("li", "song");
    row.append(el("span", "song-no", String(songs.length - i).padStart(3, "0")));

    const main = el("div");
    main.append(el("div", "song-title", s.title || "New song"));
    if (s.status === "ready") {
      const bits = [s.artist, s.lyrics_source === "none" ? "no lyrics yet" : null].filter(Boolean);
      const sub = el("div", "song-sub", bits.join(", "));
      const q = describeMelody(s.melody_quality);
      if (q) {
        const chip = el("span", `mq mq-${q.label}`, `melody ${q.label}`);
        chip.title = `${q.details} ${q.advice}`;
        sub.append(chip);
      }
      main.append(sub);
    } else if (s.status === "error") {
      main.append(el("div", "song-sub is-error", s.error || "Something went wrong while preparing this song."));
    } else {
      main.append(el("div", "song-sub", `${s.step_label || "Waiting in line"} (${Math.round((s.progress || 0) * 100)}%)`));
      const bar = el("div", "progress");
      const fill = el("i");
      fill.style.width = `${Math.round((s.progress || 0) * 100)}%`;
      bar.append(fill);
      main.append(bar);
    }
    row.append(main);

    const best = el("div", "song-best");
    if (s.best_score != null) {
      best.append(s.best_score.toLocaleString("en-US"),
        el("small", "", s.best_singer ? `best, by ${s.best_singer}` : "best score"));
    }
    row.append(best);

    const actions = el("div", "song-actions");
    if (s.status === "ready") {
      const sing = el("a", "btn btn-primary", cup.isPicking() ? "Sing the duet" : "Sing");
      sing.href = singHref(s.id);
      actions.append(sing);
    }
    if (s.status !== "processing") {
      const rm = el("button", "btn btn-quiet song-remove", "Remove");
      rm.type = "button";
      rm.setAttribute("aria-label", `Remove ${s.title || "song"}`);
      rm.addEventListener("click", async () => {
        if (rm.dataset.armed !== "1") {             // second click confirms
          rm.dataset.armed = "1";
          rm.textContent = "Really remove?";
          setTimeout(() => { rm.dataset.armed = ""; rm.textContent = "Remove"; }, 3000);
          return;
        }
        await fetch(`/api/songs/${s.id}`, { method: "DELETE" });
        refresh();
      });
      actions.append(rm);
    }
    row.append(actions);
    list.append(row);
  });
}

function renderTop() {
  const top = songs
    .filter((s) => s.status === "ready" && s.best_score != null)
    .sort((a, b) => b.best_score - a.best_score)
    .slice(0, 10);
  const list = $("top-list");
  list.textContent = "";
  $("top-empty").hidden = top.length > 0;
  top.forEach((s, i) => {
    const li = el("li");
    const a = el("a", "top-item");
    a.href = singHref(s.id);
    a.append(el("span", "top-rank", String(i + 1)));
    const main = el("span", "top-main");
    main.append(el("span", "top-title", s.title || "Untitled"));
    const sub = [s.artist, s.best_singer ? `sung by ${s.best_singer}` : null].filter(Boolean).join(", ");
    if (sub) main.append(el("span", "top-sub", sub));
    a.append(main, el("span", "top-score", s.best_score.toLocaleString("en-US")));
    li.append(a);
    list.append(li);
  });
}

function renderPicking() {
  const duet = cup.isPicking() ? cup.current() : null;
  $("pick-banner").hidden = !duet;
  if (!duet) return;
  const text = $("pick-text");
  text.textContent = "";
  text.append(el("b", "is-gold", duet.a), " and ", el("b", "is-violet", duet.b),
    " choose a song. Press “Sing the duet” on the one you want.");
}

$("search").addEventListener("input", render);
$("search").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.target.value = ""; render(); }
});
// "/" jumps to the search box, as on many sites
document.addEventListener("keydown", (e) => {
  if (e.key !== "/" || $("home").hidden || e.metaKey || e.ctrlKey) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
  e.preventDefault();
  $("search").focus();
});
cup.onUpdate(() => { if (!$("home").hidden) render(); });

// ---------------------------------------------------------------- add a song

$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const error = $("add-error");
  error.hidden = true;
  const data = new FormData(form);
  const file = data.get("file");
  if (!data.get("url").trim() && !(file && file.size)) {
    error.textContent = "Paste a YouTube link or choose an audio file first.";
    error.hidden = false;
    return;
  }
  if (!(file && file.size)) data.delete("file");
  $("add-btn").disabled = true;
  try {
    const res = await fetch("/api/songs", { method: "POST", body: data });
    if (!res.ok) throw new Error((await res.json()).detail || "The song could not be added.");
    form.reset();
    form.querySelector("details").open = false;
    refresh();
  } catch (err) {
    error.textContent = err.message === "Failed to fetch"
      ? "Kairaok is not running. Start it again with run.sh." : err.message;
    error.hidden = false;
  } finally {
    $("add-btn").disabled = false;
  }
});

route();
