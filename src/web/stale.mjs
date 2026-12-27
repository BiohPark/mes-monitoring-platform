// Whether what this browser shows is the present (decided in the browser, FR-SELF-3): one judgement for the band on top and
// for the screens that dim what they show. data: the last summary; receivedMono: when it came, on a clock that a time
// correction does not move; now: that clock. people: also what only the people who work with it should read.
// -> null, or { kind, at }: what is wrong and when it was last right.
export function staleOf({ data: d, error, receivedMs, receivedMono }, now, people = false) {
  // no answer for 15 s (one is asked for every 5 s: three missed — a request that hangs counts as missed), or none
  // ever came and asking failed; judged before the heartbeat, which an old answer cannot speak for
  if ((!d && !!error) || (receivedMono != null && now - receivedMono > 15000)) return { kind: 'unreachable', at: receivedMs || null };
  if (!d) return null;
  // the heartbeat's age on the server's clock (the summary's own time) plus how long ago it came — not this PC's clock
  const hb = d.platform.last_heartbeat_utc ? new Date(d.platform.last_heartbeat_utc).getTime() : null;
  const age = hb == null ? null : new Date(d.generated_utc).getTime() - hb + (receivedMono != null ? now - receivedMono : 0);
  if (hb == null || age > (d.platform.self_stale_s || 30) * 1000) return { kind: 'stopped', at: hb };
  // it collects, and what it collects is not all saved: what is shown may be older than its time says
  if (people && ['degraded', 'stale'].includes(d.platform.health)) return { kind: 'degraded', at: d.platform.last_full_save_utc || null };
  return null;
}
