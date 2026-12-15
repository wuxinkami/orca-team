// Keep every match. Callers decide whether collisions are safe for their operation.
export function indexRows(rows, keyOf) {
  const buckets = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  return key => buckets.get(key) || [];
}
