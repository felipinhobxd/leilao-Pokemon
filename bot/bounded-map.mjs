export function setBoundedMapEntry(map, key, value, maxEntries) {
  if (!(map instanceof Map)) throw new TypeError("map must be a Map");
  const limit = Math.max(1, Math.floor(Number(maxEntries) || 1));

  if (map.has(key)) map.delete(key);
  map.set(key, value);

  while (map.size > limit) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }

  return map.size;
}
