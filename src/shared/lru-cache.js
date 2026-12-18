export function createLruCache({
  maxEntries = Infinity,
  maxBytes = Infinity,
  canEvict = () => true,
  onEvict = () => {},
} = {}) {
  const map = new Map();
  let bytes = 0;

  function remove(key, notify = false) {
    if (!map.has(key)) return false;
    const item = map.get(key);
    bytes -= item.bytes;
    map.delete(key);
    if (notify) onEvict(key, item.value, item.bytes);
    return true;
  }

  function evict(extraEntries = 0, extraBytes = 0) {
    if (map.size + extraEntries <= maxEntries && bytes + extraBytes <= maxBytes) return;
    for (const [key, item] of map) {
      if (map.size + extraEntries <= maxEntries && bytes + extraBytes <= maxBytes) break;
      if (canEvict(key, item.value, item.bytes)) remove(key, true);
    }
  }

  return {
    get size() {
      return map.size;
    },
    get bytes() {
      return bytes;
    },
    has: key => map.has(key),
    peek: key => map.get(key)?.value,
    get(key) {
      const item = map.get(key);
      if (!item) return undefined;
      map.delete(key);
      map.set(key, item);
      return item.value;
    },
    set(key, value, itemBytes = 0) {
      const existing = map.get(key);
      if (existing) {
        bytes -= existing.bytes;
        map.delete(key);
      } else {
        evict(1, itemBytes);
      }
      map.set(key, {value, bytes: itemBytes});
      bytes += itemBytes;
      evict(0, 0);
      return value;
    },
    resize(key, nextBytes) {
      const item = map.get(key);
      if (!item) return false;
      bytes += nextBytes - item.bytes;
      item.bytes = nextBytes;
      evict(0, 0);
      return true;
    },
    evict,
    delete: (key, notify = false) => remove(key, notify),
    clear(notify = false) {
      if (notify) {
        for (const [key, item] of map) onEvict(key, item.value, item.bytes);
      }
      map.clear();
      bytes = 0;
    },
    values: () => Array.from(map.values(), item => item.value),
    keys: () => [...map.keys()],
  };
}
