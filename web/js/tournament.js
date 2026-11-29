// Tournament: every singer sings one duet against every other singer.
// The two pick a song together; each one's score from that song is added to
// their points. Most points wins. The state is kept on the server
// (library/tournament.json), so a reload or a restart loses nothing.

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const fmt = (x) => Math.round(x).toLocaleString("en-US");

let T = { players: [], matches: [], started: false };
let picking = false;
let onChange = () => {};

// ------------------------------------------------------------------- state

function normalize(data) {
  const t = data && typeof data === "object" ? data : {};
  return {
    players: Array.isArray(t.players) ? t.players.filter((p) => typeof p === "string") : [],
    matches: Array.isArray(t.matches) ? t.matches : [],
    started: !!t.started,
  };
}

export async function load() {
  try { T = normalize(await (await fetch("/api/tournament")).json()); } catch { /* keep what we have */ }
  render();
}

async function save() {
  try {
    await fetch("/api/tournament", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(T),
    });
  } catch { /* the server is restarting: the next change saves it */ }
}

/** The duet that is up next, or null. */
export function current() {
  return T.started ? T.matches.find((m) => !m.result) || null : null;
}
export function find(id) {
  return T.matches.find((m) => m.id === id) || null;
}
export const isPicking = () => picking && !!current();
export function setPicking(on) {
  picking = on && !!current();
  render();
}
export function onUpdate(fn) { onChange = fn; }

/** Store a sung duet. Returns false if it was already recorded. */
export async function record(id, result) {
  const m = find(id);
  if (!m || m.result) return false;
  m.result = { ...result, at: Date.now() };
  picking = false;
  await save();
  render();
  return true;
}

// Round robin by the circle method: in every round each singer sings once
// (with an odd number, one sits out), so nobody sings twice in a row more
// than needed. Who gets the first microphone alternates.
function schedule(names) {
  const list = [...names];
  for (let i = list.length - 1; i > 0; i--) {     // a fresh order every tournament
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  if (list.length % 2) list.push(null);
  const n = list.length, out = [];
  for (let r = 0; r < n - 1; r++) {
    for (let i = 0; i < n / 2; i++) {
      const a = list[i], b = list[n - 1 - i];
      if (a === null || b === null) continue;
      out.push((r + i) % 2 ? [b, a] : [a, b]);
    }
    list.splice(1, 0, list.pop());                // rotate everyone but the first
  }
  return out.map(([a, b], k) => ({ id: `m${k + 1}`, a, b, result: null }));
}

export function standings() {
  const rows = new Map(T.players.map((p) => [p, { name: p, points: 0, won: 0, sung: 0 }]));
  for (const m of T.matches) {
    if (!m.result) continue;
    const [x, y] = m.result.scores;
    for (const [p, pts] of [[m.a, x], [m.b, y]]) {
      const r = rows.get(p);
      if (r) { r.points += pts; r.sung += 1; }
    }
    const winner = x === y ? null : rows.get(x > y ? m.a : m.b);
    if (winner) winner.won += 1;
  }
  return [...rows.values()].sort((p, q) => q.points - p.points || q.won - p.won || p.name.localeCompare(q.name));
}

const pairs = (n) => (n * (n - 1)) / 2;

// ------------------------------------------------------------------ render

function render() {
  const live = T.started;
  $("cup-setup").hidden = live;
  $("cup-live").hidden = !live;
  if (live) renderLive(); else renderSetup();
  document.body.classList.toggle("is-picking", isPicking());
  onChange();
}

function renderSetup() {
  const list = $("cup-names");
  list.textContent = "";
  T.players.forEach((name) => {
    const li = el("li", "cup-name");
    li.append(el("span", "", name));
    const rm = el("button", "cup-remove", "×");
    rm.type = "button";
    rm.setAttribute("aria-label", `Remove ${name}`);
    rm.addEventListener("click", () => {
      T.players = T.players.filter((p) => p !== name);
      save();
      render();
    });
    li.append(rm);
    list.append(li);
  });
  const n = T.players.length;
  $("cup-start").disabled = n < 2;
  $("cup-count").textContent = n < 2
    ? "Add at least two singers."
    : `${n} singers sing ${pairs(n)} ${pairs(n) === 1 ? "duet" : "duets"}, each singer ${n - 1}.`;
}

function renderLive() {
  const next = current();
  const done = T.matches.filter((m) => m.result).length;
  $("cup-next").hidden = !next;
  $("cup-champion").hidden = !!next;
  const table = standings();
  if (next) {
    $("cup-round").textContent = `Duet ${done + 1} of ${T.matches.length}`;
    $("cup-a").textContent = $("cup-a2").textContent = next.a;
    $("cup-b").textContent = $("cup-b2").textContent = next.b;
    $("cup-pick").textContent = isPicking() ? "Choosing a song…" : "Choose a song";
    $("cup-pick").disabled = isPicking();
    $("cup-later").hidden = T.matches.length - done < 2;
    $("cup-end").textContent = "End the tournament";
  } else {
    const top = table[0];
    const shared = table.filter((r) => r.points === top.points && r.won === top.won);
    $("cup-winner").textContent = shared.length > 1
      ? `${shared.map((r) => r.name).join(" and ")} share the win`
      : `${top.name} wins`;
    $("cup-end").textContent = "New tournament";
  }

  const body = $("cup-table");
  body.textContent = "";
  table.forEach((r, i) => {
    const tr = el("tr", i === 0 && done ? "is-lead" : "");
    tr.append(el("td", "place", String(i + 1)), el("td", "who", r.name),
      el("td", "num", String(r.won)), el("td", "num", fmt(r.points)));
    body.append(tr);
  });

  const played = T.matches.filter((m) => m.result).sort((p, q) => q.result.at - p.result.at);
  $("cup-played").hidden = !played.length;
  $("cup-played-sum").textContent = `Duets sung (${played.length})`;
  const res = $("cup-results");
  res.textContent = "";
  for (const m of played) {
    const [x, y] = m.result.scores;
    const li = el("li");
    const line = el("span", "duel");
    const a = el("span", x > y ? "is-win" : "", m.a), b = el("span", y > x ? "is-win" : "", m.b);
    line.append(a, ` ${fmt(x)} : ${fmt(y)} `, b);
    li.append(line, el("span", "song", m.result.title || "a song"));
    res.append(li);
  }
}

// ---------------------------------------------------------------- controls

$("cup-add").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("cup-name");
  const name = input.value.trim().replace(/\s+/g, " ").slice(0, 24);
  if (!name) return;
  if (T.players.some((p) => p.toLowerCase() === name.toLowerCase())) {
    input.setCustomValidity(`${name} is already in.`);
    input.reportValidity();
    return;
  }
  T.players.push(name);
  input.value = "";
  save();
  render();
  input.focus();
});
$("cup-name").addEventListener("input", (e) => e.target.setCustomValidity(""));

$("cup-start").addEventListener("click", () => {
  if (T.players.length < 2) return;
  T.matches = schedule(T.players);
  T.started = true;
  picking = false;
  save();
  render();
});

$("cup-pick").addEventListener("click", () => {
  setPicking(true);
  $("songbook").scrollIntoView({ behavior: "smooth", block: "start" });
  $("search").focus({ preventScroll: true });
});
$("pick-cancel").addEventListener("click", () => setPicking(false));

$("cup-later").addEventListener("click", () => {
  const next = current();
  if (!next) return;
  T.matches = [...T.matches.filter((m) => m !== next), next];   // to the back of the queue
  picking = false;
  save();
  render();
});

$("cup-end").addEventListener("click", (e) => {
  const btn = e.currentTarget;
  const finished = !current();
  if (!finished && btn.dataset.armed !== "1") {        // second click confirms
    btn.dataset.armed = "1";
    btn.textContent = "End it? Click again";
    setTimeout(() => { btn.dataset.armed = ""; render(); }, 3000);
    return;
  }
  btn.dataset.armed = "";
  T = { players: T.players, matches: [], started: false };   // keep the names for the next one
  picking = false;
  save();
  render();
});
