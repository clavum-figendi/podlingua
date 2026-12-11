// Line-by-line study helpers over transcript segments (sorted by start). Pure.
/** Index of the line being spoken at t: the last one that has started. -1 before the first line. */
export function lineIndexAt(segments, t) {
  let lo = 0, hi = segments.length - 1, found = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (segments[mid].start <= t) { found = mid; lo = mid + 1; } else hi = mid - 1; }
  return found;
}
/** The line still to be heard at t: the first one that has not ended yet. -1 after the last line. */
export function lineToHear(segments, t) {
  const from = Math.max(0, lineIndexAt(segments, t));
  for (let i = from; i < segments.length; i++) if (segments[i].end > t + 0.05) return i;
  return -1;
}
/**
 * Target line for "previous" (-1), "replay" (0) and "next" (+1) relative to `current`.
 * Like a music player, "previous" restarts the current line once more than 1.5 s of it has played.
 */
export function stepLine(segments, current, delta, t) {
  if (!segments.length) return -1;
  const base = Math.max(0, current);
  if (delta < 0 && current >= 0 && t - segments[base].start > 1.5 && t <= segments[base].end + 0.3) return base;
  return Math.max(0, Math.min(segments.length - 1, base + delta));
}
