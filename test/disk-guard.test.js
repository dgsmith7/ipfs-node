import test from "node:test";
import assert from "node:assert/strict";
import { createDiskGuard } from "../src/disk-guard.js";

function setup(volumeAvailable = 1000n, uploadAvailable = 1000n) {
  const readings = { volume: volumeAvailable, upload: uploadAvailable };
  const warnings = [];
  const errors = [];
  const guard = createDiskGuard({
    volumePath: "volume",
    uploadPath: "upload",
    guestStopPercent: 85,
    adminStopPercent: 90,
    logger: { warn: (...args) => warnings.push(args), error: (...args) => errors.push(args) },
    readStat: async (path, options) => {
      assert.deepEqual(options, { bigint: true });
      if (readings[path] instanceof Error) throw readings[path];
      return { blocks: 1000n, bavail: readings[path], bsize: 4096n };
    },
  });
  return { guard, readings, warnings, errors };
}

test("disk thresholds protect both filesystems and reserve headroom for admin", async () => {
  const { guard, readings, warnings } = setup(151n, 1000n);
  await guard.requireSpace("guest");
  readings.volume = 150n;
  await assert.rejects(guard.requireSpace("guest"), { status: 503 });
  assert.equal(warnings.at(-1)[0].filesystem, "kubo-volume");
  await guard.requireSpace("admin");
  readings.volume = 100n;
  await assert.rejects(guard.requireSpace("admin"), { status: 503 });
  readings.volume = 1000n;
  readings.upload = 150n;
  await assert.rejects(guard.requireSpace("guest"), { status: 503 });
  assert.equal(warnings.at(-1)[0].filesystem, "upload-filesystem");
});

test("disk summary reports total and available bytes with the same usage basis as the guard", async () => {
  const { guard } = setup(150n, 500n);
  assert.deepEqual(await guard.storageSummary(), {
    "kubo-volume": { totalBytes: 4096000, availableBytes: 614400, usedPercent: 85 },
    "upload-filesystem": { totalBytes: 4096000, availableBytes: 2048000, usedPercent: 50 },
  });
});

test("unreadable or invalid filesystem statistics fail closed and are logged", async () => {
  const { guard, readings, errors } = setup();
  readings.volume = new Error("disk inaccessible");
  await assert.rejects(guard.requireSpace("admin"), { status: 503, message: "Storage capacity check unavailable" });
  await assert.rejects(guard.storageSummary(), { status: 503, message: "Storage capacity check unavailable" });
  readings.volume = 1001n;
  await assert.rejects(guard.requireSpace("guest"), { status: 503, message: "Storage capacity check unavailable" });
  assert.equal(errors.length, 3);
});

test("invalid or inverted disk thresholds are rejected", () => {
  const options = { volumePath: "volume", uploadPath: "upload", logger: console };
  assert.throws(() => createDiskGuard({ ...options, guestStopPercent: 0, adminStopPercent: 90 }), /Invalid disk/);
  assert.throws(() => createDiskGuard({ ...options, guestStopPercent: 91, adminStopPercent: 90 }), /Invalid disk/);
  assert.throws(() => createDiskGuard({ ...options, guestStopPercent: 85, adminStopPercent: 101 }), /Invalid disk/);
});
