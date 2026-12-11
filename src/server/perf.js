'use strict';
// A window of recent timings (D2): the last 60 minutes or 2 000 entries, whichever is smaller. Memory only, from this
// process start. add() never throws: it runs right after a commit.
const WINDOW_MS = 3600e3;
const MAX = 2000;

function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}
const r1 = v => (v == null ? null : Math.round(v * 10) / 10);

function createPerf({ now = () => Date.now(), windowMs = WINDOW_MS, max = MAX } = {}) {
  const items = [];
  const trim = t => { while (items.length && (items.length > max || items[0].at < t - windowMs)) items.shift(); };
  return {
    add(x) { try { const t = now(); items.push({ at: t, ...x }); trim(t); } catch { /* timings never stop a write */ } },
    // { n, tx_ms: { p50, p95, max }, lock_ms: { p95, max }, failed: { <code>: n }, gave_up, window_s }
    summary() {
      trim(now());
      const tx = items.filter(x => x.tx_ms != null).map(x => x.tx_ms).sort((a, b) => a - b);
      const lock = items.filter(x => x.lock_ms != null).map(x => x.lock_ms).sort((a, b) => a - b);
      const failed = {}; let gaveUp = 0;
      for (const x of items) { if (x.failed != null) failed[String(x.failed)] = (failed[String(x.failed)] || 0) + 1; if (x.gave_up) gaveUp++; }
      return { n: tx.length, window_s: items.length ? Math.round((now() - items[0].at) / 1000) : 0,
        tx_ms: { p50: r1(pct(tx, 0.5)), p95: r1(pct(tx, 0.95)), max: r1(tx[tx.length - 1] ?? null) },
        lock_ms: { p95: r1(pct(lock, 0.95)), max: r1(lock[lock.length - 1] ?? null) }, failed, gave_up: gaveUp };
    },
  };
}

module.exports = { createPerf, pct };
