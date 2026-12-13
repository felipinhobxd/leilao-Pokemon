import test from "node:test";
import assert from "node:assert/strict";
import { setBoundedMapEntry } from "./bounded-map.mjs";

test("keeps the newest entries and evicts the least recently written key", () => {
  const map = new Map([["a", 1], ["b", 2]]);
  setBoundedMapEntry(map, "c", 3, 2);
  assert.deepEqual([...map], [["b", 2], ["c", 3]]);
});

test("refreshing an existing key also refreshes its LRU position", () => {
  const map = new Map([["a", 1], ["b", 2]]);
  setBoundedMapEntry(map, "a", 3, 2);
  setBoundedMapEntry(map, "c", 4, 2);
  assert.deepEqual([...map], [["a", 3], ["c", 4]]);
});

test("rejects non-Map inputs and always retains at least one entry", () => {
  assert.throws(() => setBoundedMapEntry({}, "a", 1, 2), TypeError);
  const map = new Map();
  setBoundedMapEntry(map, "a", 1, 0);
  assert.deepEqual([...map], [["a", 1]]);
});
