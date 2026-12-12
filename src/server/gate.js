'use strict';
// Collection gate (S-34): at most `max` adapter calls run at the same time. A place is given back when the adapter call
// has really ended — not when the engine stopped waiting for it — so the number of calls in flight never passes the
// limit; an adapter that ignores its cancel keeps its place until it returns.
// acquire(valid) -> Promise<release | null>: waits in line (first come, first served). null: not started — the gate was
//   closed (a stop), or `valid()` said no when its turn came (the source was switched off or changed meanwhile).
// tryAcquire() -> release | null: no waiting (source tests).
function createGate(max = 8) {
  let running = 0; let closed = false; let lastGrantMs = Date.now();
  const queue = [];
  const grant = () => { running++; lastGrantMs = Date.now(); let done = false; return () => { if (done) return; done = true; running--; pump(); }; };
  function pump() {
    while (queue.length && (closed || running < max)) {
      const e = queue.shift();
      if (closed || (e.valid && !e.valid())) e.resolve(null); else e.resolve(grant());
    }
  }
  return {
    acquire(valid) {
      if (closed) return Promise.resolve(null);
      if (running < max && !queue.length) return Promise.resolve(valid && !valid() ? null : grant());
      return new Promise(resolve => { queue.push({ resolve, valid }); });
    },
    tryAcquire() { return !closed && running < max && !queue.length ? grant() : null; },
    setMax(n) { if (Number.isInteger(n) && n >= 1) { max = n; pump(); } },
    close() { closed = true; pump(); },
    open() { closed = false; },
    get max() { return max; }, get running() { return running; }, get queued() { return queue.length; }, get lastGrantMs() { return lastGrantMs; },
  };
}
module.exports = { createGate };
