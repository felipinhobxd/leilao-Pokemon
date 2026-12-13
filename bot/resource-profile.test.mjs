import test from "node:test";
import assert from "node:assert/strict";
import {
  detectContainerMemoryLimitMb,
  parseCgroupMemoryLimitBytes,
  resolveBotResourceProfile,
} from "./resource-profile.mjs";

test("parses cgroup v2 byte limits and unlimited sentinels", () => {
  assert.equal(parseCgroupMemoryLimitBytes("536870912"), 536870912);
  assert.equal(parseCgroupMemoryLimitBytes("max"), null);
  assert.equal(parseCgroupMemoryLimitBytes("9223372036854771712"), null);
  assert.equal(parseCgroupMemoryLimitBytes("not-a-number"), null);
});

test("detects a 512 MiB cgroup v2 container", () => {
  const profile = resolveBotResourceProfile({
    env: {},
    readFile: file => {
      if (file === "/sys/fs/cgroup/memory.max") return "536870912";
      throw Object.assign(new Error("not found"), { code: "ENOENT" });
    },
  });

  assert.equal(profile.memoryLimitMb, 512);
  assert.equal(profile.profile, "low-memory");
  assert.equal(profile.maxOldSpaceMb, 160);
  assert.equal(profile.maxSemiSpaceMb, 4);
  assert.equal(profile.cacheLimits.pollMessages, 48);
});

test("detects cgroup v1 and respects an explicit low-memory profile", () => {
  const v1 = detectContainerMemoryLimitMb({
    env: {},
    readFile: file => {
      if (file === "/sys/fs/cgroup/memory.max") throw Object.assign(new Error("missing"), { code: "ENOENT" });
      if (file === "/sys/fs/cgroup/memory/memory.limit_in_bytes") return String(512 * 1024 * 1024);
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
  });
  assert.equal(v1, 512);

  const forced = resolveBotResourceProfile({
    env: { BOT_MEMORY_PROFILE: "low" },
    readFile: () => { throw new Error("cgroup unavailable"); },
  });
  assert.equal(forced.profile, "low-memory");
  assert.equal(forced.memoryLimitMb, null);
});

test("keeps the standard profile on larger hosts and supports bounded overrides", () => {
  const profile = resolveBotResourceProfile({
    env: { BOT_MAX_OLD_SPACE_MB: "900", BOT_MAX_SEMI_SPACE_MB: "20" },
    readFile: () => "2147483648",
  });

  assert.equal(profile.profile, "standard");
  assert.equal(profile.memoryLimitMb, 2048);
  assert.equal(profile.maxOldSpaceMb, 768);
  assert.equal(profile.maxSemiSpaceMb, 16);
  assert.equal(profile.cacheLimits.pollMessages, 200);
});

test("an explicit standard profile overrides a small detected cgroup", () => {
  const profile = resolveBotResourceProfile({
    env: { BOT_MEMORY_PROFILE: "standard" },
    readFile: () => "536870912",
  });
  assert.equal(profile.profile, "standard");
  assert.equal(profile.maxOldSpaceMb, 384);
});


test("low-memory profile constrains local logs and backup retention", () => {
  const profile = resolveBotResourceProfile({
    env: { BOT_MEMORY_PROFILE: "low" },
    readFile: () => { throw new Error("cgroup unavailable"); },
  });
  assert.equal(profile.logRetentionDays, 2);
  assert.equal(profile.localBackupKeep, 1);
  assert.equal(profile.diskLogIntervalMs, 600_000);
});
