// Difference between two JSON values, so an open dashboard is sent what changed instead of the whole
// picture every time. A patch is `[value]` (put this here), `0` (remove the key), or an object with a
// patch per changed key. Lists are compared entry by entry only when they hold the same ids in the same
// order; any other change replaces the list. web/app.js holds the matching applyDelta.
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameItems = (a, b) => a.length === b.length && a.length > 0 && a.every((item, i) => plain(item) && plain(b[i]) && item.id !== undefined && item.id === b[i].id);

// Returns undefined when nothing changed. Both sides must be plain JSON data.
export function delta(before, after) {
  if (before === after) return undefined;
  const lists = Array.isArray(before) && Array.isArray(after);
  if (lists ? !sameItems(before, after) : !(plain(before) && plain(after)))
    return lists && JSON.stringify(before) === JSON.stringify(after) ? undefined : [after];
  const patch = {}; let changed = false;
  for (const key of Object.keys(after)) {
    const part = Object.hasOwn(before, key) ? delta(before[key], after[key]) : [after[key]];
    if (part !== undefined) { patch[key] = part; changed = true; }
  }
  if (!lists) for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) { patch[key] = 0; changed = true; }
  return changed ? patch : undefined;
}
