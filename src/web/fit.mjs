// How many rows each list of a wall board may show, so that the whole board fits the screen (a wall is never scrolled).
// Pure: heights in, numbers out — the same heights always give the same answer, so nothing moves while nothing changes.
//   room     the height there is for the grid
//   gap      the space between two grid rows
//   widgets  in the order they are drawn: { line, base, list: null | { key, rows: [height, …], more } }
//            line   which grid row it stands in (a grid row is as high as its highest widget)
//            base   its height without any list row and without the 「and N more」 line
//            more   the height of that line, needed unless every row is shown
// → { rows: { key: n }, over: true when the board does not fit even without a single row (each list then shows one,
//     or all of them where that takes no more than the line saying they are missing) }
export function fitRows({ room, gap = 0, widgets }) {
  const lists = widgets.filter(w => w.list).map(w => w.list);
  const sums = new Map(lists.map(l => { let s = 0; return [l, [0, ...l.rows.map(h => (s += h))]]; }));
  // (a list whose rows all together are no higher than the line that would say they are missing is shown whole from the start)
  const n = new Map(lists.map(l => [l, sums.get(l)[l.rows.length] <= l.more ? l.rows.length : 0]));
  const high = (w, k) => (w.list ? w.base + sums.get(w.list)[k] + (k < w.list.rows.length ? w.list.more : 0) : w.base);
  // (half a pixel: heights are measured in fractions)
  const fits = (list, k) => {
    const lines = new Map();
    for (const w of widgets) lines.set(w.line, Math.max(lines.get(w.line) || 0, high(w, w.list && w.list === list ? k : n.get(w.list))));
    let sum = gap * Math.max(0, lines.size - 1); for (const h of lines.values()) sum += h;
    return sum <= room + 0.5;
  };
  const answer = over => ({ rows: Object.fromEntries(lists.map(l => [l.key, n.get(l)])), over });
  if (!fits(null, 0)) { for (const l of lists) n.set(l, Math.max(n.get(l), Math.min(1, l.rows.length))); return answer(true); }
  // one row each in turn, from the top: a list waits at the first row there is no room for — unless all of it fits (the
  // last rows can take less than the line that says they are missing: that also makes room for a list that waited, so
  // it goes on until a whole round has changed nothing)
  for (let more = true; more;) {
    more = false;
    for (const l of lists) {
      const k = n.get(l) + 1; if (k > l.rows.length) continue;
      if (fits(l, k)) n.set(l, k); else if (fits(l, l.rows.length)) n.set(l, l.rows.length); else continue;
      more = true;
    }
  }
  return answer(false);
}
