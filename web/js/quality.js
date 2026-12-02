// How well a song's melody was traced, in words. The numbers come from the
// server (analysis.melody_quality): there is no correct melody to compare with,
// so the bars are compared with what the analysis heard in the vocal track.

const pct = (x) => `${Math.round(x * 100)}%`;

export const LABELS = { good: "good", fair: "fair", rough: "rough" };

/** One-line summary plus the details behind it, or null if not rated yet. */
export function describe(q) {
  if (!q || !q.label) return null;
  const parts = [`Bars cover ${pct(q.covered)} of the time someone sings.`];
  if (q.fit != null) {
    parts.push(`Where the singer holds a clear pitch, ${pct(q.fit)} of it has a matching bar.`);
  } else {
    parts.push("The vocal has almost no clear pitch (rap or speech), so mainly the timing was traced.");
  }
  if (q.pitched != null) {
    parts.push(`${pct(q.pitched)} of the bars are scored on pitch; dashed bars count timing only.`);
  }
  const advice = {
    good: "The score should be a reliable guide.",
    fair: "Some passages may be missing or off, so take the score as a fair guide.",
    rough: "Many passages are missing or off, so the score is only a rough guide. “Trace the melody again” may help.",
  }[q.label];
  return { label: q.label, summary: `Melody tracking: ${q.label}`, details: parts.join(" "), advice };
}
