// Whose turn it is on a wall that shows boards in rotation. Pure. A turn is a place in the rotation as it was saved, not
// in what is left of it: a board switched off elsewhere in it does not move the one that is being shown.
//   all  the uids of the rotation, in order (one may be there twice)
//   on   Set of the uids (lower case) that can be shown, or null when that is not known: then every one is tried
//   pos  the place that is due
// → { places: the places that can be shown, at: the one to show now (null: none), next: the one after it }
export function turn(all, on, pos) {
  const places = all.map((u, i) => i).filter(i => !on || on.has(String(all[i]).toLowerCase()));
  if (!places.length) return { places, at: null, next: 0 };
  const at = places.find(i => i >= pos) ?? places[0];
  return { places, at, next: places.find(i => i > at) ?? places[0] };
}
