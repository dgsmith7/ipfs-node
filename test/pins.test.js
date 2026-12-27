import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import { createPinService } from "../src/pins.js";
import { createDiskGuard } from "../src/disk-guard.js";
import { createMutationQueue } from "../src/mutation-queue.js";
import { createKuboClient, KuboError } from "../src/kubo.js";
import { createApp } from "../src/app.js";
import { adminOwnerUpdate } from "../src/config.js";

const mongoUri = process.env.TEST_MONGO_URI;
const allowDiskGuard = { async requireSpace() {} };

test("mutation queue serializes operations and limits waiting requests", async () => {
  const queue = createMutationQueue(1);
  const first = await queue.acquire();
  const second = queue.acquire();
  assert.throws(() => queue.acquire(), { status: 503 });
  let acquired = false;
  second.then(() => { acquired = true; });
  await Promise.resolve();
  assert.equal(acquired, false);
  first();
  const release = await second;
  release();
  (await queue.acquire())();
});

test("upload, pin and remove with isolated Kubo and MongoDB", {
  skip: !mongoUri || !process.env.TEST_KUBO_URL,
}, async (t) => {
  const mongoHost = new URL(mongoUri).hostname;
  const kuboHost = new URL(process.env.TEST_KUBO_URL).hostname;
  if (!["127.0.0.1", "localhost"].includes(mongoHost) ||
      !["127.0.0.1", "localhost"].includes(kuboHost)) {
    throw new Error("Test services must be isolated and local");
  }
  const client = new MongoClient(mongoUri);
  await client.connect();
  const db = client.db(`copilot_ipfs_test_${crypto.randomUUID().replaceAll("-", "")}`);
  const dir = await mkdtemp(join(tmpdir(), "copilot-ipfs-upload-"));
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.dropDatabase();
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const users = db.collection("users");
  const pins = db.collection("pins");
  await users.insertMany([
    { ownerId: "a", status: "active", capacityBytes: 10000 },
    { ownerId: "admin", status: "active", capacityBytes: 6000 },
  ]);
  const kuboToken = process.env.TEST_KUBO_TOKEN;
  const rpcHeaders = kuboToken ? { Authorization: `Bearer ${kuboToken}` } : {};
  const kubo = createKuboClient(process.env.TEST_KUBO_URL, kuboToken);
  const repository = await kubo.repoStat();
  assert.ok(repository.sizeBytes >= 0);
  assert.ok(repository.storageTargetBytes > 0);
  const nodeStats = await kubo.nodeStats();
  assert.match(nodeStats.version, /^0\.43\./);
  assert.ok(nodeStats.peerCount >= 0);
  assert.ok(Date.parse(nodeStats.startedAt) <= Date.now());
  assert.ok(Array.isArray(await kubo.recursivePinRoots()));
  if (kuboToken) {
    const rpc = (path, headers = {}) => fetch(`${process.env.TEST_KUBO_URL}/api/v0/${path}`, { method: "POST", headers });
    assert.equal((await rpc("id")).status, 403);
    assert.equal((await rpc("id", rpcHeaders)).status, 200);
    assert.equal((await rpc("config/show", rpcHeaders)).status, 403);
  }
  let availableBlocks = 1000n;
  const diskGuard = createDiskGuard({
    volumePath: "volume",
    uploadPath: "upload",
    guestStopPercent: 85,
    adminStopPercent: 90,
    logger: { warn() {}, error() {} },
    readStat: async () => ({ blocks: 1000n, bavail: availableBlocks, bsize: 4096n }),
  });
  const service = createPinService({ users, pins, kubo, maxPinBytes: 10000, maxDagBlocks: 100000, guestCapacityBytes: 20000, diskGuard });
  await service.initialize();
  const path = join(dir, "upload.txt");
  await writeFile(path, `isolated ipfs test ${crypto.randomUUID()}`);
  const uploaded = await kubo.add({ path, mimetype: "text/plain", originalname: "upload.txt" });
  const canonical = await kubo.canonicalCid(uploaded.cid);
  assert.equal(await kubo.isPinned(canonical), false);
  const result = await service.create("a", uploaded.cid, "upload");
  assert.equal(result.status, "pinned");
  assert.equal(await kubo.isPinned(canonical), true);
  assert.ok((await users.findOne({ ownerId: "a" })).volumeBytes > 0);
  await kubo.pinRemove(canonical);
  await service.initialize();
  assert.equal(await kubo.isPinned(canonical), true);
  await service.remove("a", result.requestid);
  assert.equal(await kubo.isPinned(canonical), false);
  assert.equal((await users.findOne({ ownerId: "a" })).volumeBytes, 0);

  await writeFile(path, `existing direct pin ${crypto.randomUUID()}`);
  const directUpload = await kubo.add({ path, mimetype: "text/plain", originalname: "upload.txt" });
  const directCid = await kubo.canonicalCid(directUpload.cid);
  const directUrl = new URL("/api/v0/pin/add", process.env.TEST_KUBO_URL);
  directUrl.searchParams.set("arg", directCid);
  directUrl.searchParams.set("recursive", "false");
  assert.equal((await fetch(directUrl, { method: "POST", headers: rpcHeaders })).status, 200);
  assert.equal(await kubo.isDirectlyPinned(directCid), true);
  const directRecord = await service.create("a", directUpload.cid, "direct");
  await service.remove("a", directRecord.requestid);
  assert.equal(await kubo.isPinned(directCid), true);
  await kubo.pinRemove(directCid);

  if (!kuboToken) {
    const emptyRawCid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
    const putEmpty = await fetch(`${process.env.TEST_KUBO_URL}/api/v0/block/put?format=raw`, {
      method: "POST",
      body: (() => { const form = new FormData(); form.append("file", new Blob([])); return form; })(),
    });
    assert.equal(putEmpty.status, 200);
    assert.equal((await kubo.statCid(emptyRawCid, 0)).size, 0);
  }

  const largePath = join(dir, "large.bin");
  await writeFile(largePath, crypto.randomBytes(700000));
  const large = await kubo.add({ path: largePath, mimetype: "application/octet-stream", originalname: "large.bin" });
  const largeCanonical = await kubo.canonicalCid(large.cid);
  assert.ok((await kubo.statCid(largeCanonical, 1000000, 1000)).size > 600000);
  await assert.rejects(kubo.statCid(largeCanonical, 100, 1000), { status: 413 });
  await assert.rejects(kubo.statCid(largeCanonical, 1000000, 1), { status: 413 });

  const apiTokens = db.collection("api_tokens");
  const tokenHash = (token) => crypto.createHash("sha256").update(token).digest("hex");
  await apiTokens.insertOne({ tokenHash: tokenHash("test-token"), ownerId: "a", scopes: ["admin"] });
  await users.updateOne({ ownerId: "a" }, { $set: { capacityBytes: 60 } });
  const uploadDir = join(dir, "incoming");
  const app = await createApp({
    mongo: client, mongoDbName: db.databaseName, apiTokens, pins, kubo, pinService: service,
    maxUploadBytes: 128, logger: { error() {} }, tokenHash, uploadDir,
  });
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const api = `http://127.0.0.1:${server.address().port}`;
  const identity = await fetch(`${api}/health/node-info`);
  assert.equal(identity.status, 200);
  assert.match((await identity.json()).peerId, /^[a-zA-Z0-9]{32,128}$/);
  assert.equal((await fetch(`${api}/pins`)).status, 401);
  const contents = [`A-${crypto.randomUUID()}`, `B-${crypto.randomUUID()}`];
  const responses = await Promise.all(contents.map((content) => {
    const form = new FormData();
    form.append("file", new Blob([content], { type: "text/plain" }), "test.txt");
    return fetch(`${api}/pins`, { method: "POST", headers: { Authorization: "Bearer test-token" }, body: form });
  }));
  assert.deepEqual(responses.map((response) => response.status).sort(), [202, 413]);
  const acceptedIndex = responses.findIndex((response) => response.status === 202);
  const accepted = await responses[acceptedIndex].json();
  assert.deepEqual(Object.keys(accepted).sort(), ["cid", "created", "name", "requestid", "status"]);
  assert.equal(accepted.status, "pinned");
  const catUrl = new URL("/api/v0/cat", process.env.TEST_KUBO_URL);
  catUrl.searchParams.set("arg", accepted.cid);
  if (kuboToken) {
    assert.equal((await fetch(catUrl, { method: "POST", headers: rpcHeaders })).status, 403);
    const gatewayUrl = new URL(`/ipfs/${accepted.cid}`, process.env.TEST_KUBO_URL);
    gatewayUrl.port = "8080";
    assert.equal(await (await fetch(gatewayUrl)).text(), contents[acceptedIndex]);
  } else {
    assert.equal(await (await fetch(catUrl, { method: "POST" })).text(), contents[acceptedIndex]);
  }
  const list = await (await fetch(`${api}/pins`, { headers: { Authorization: "Bearer test-token" } })).json();
  assert.equal(list.count, 1);
  assert.deepEqual(list.results, [accepted]);
  assert.equal(list.next, null);
  const inspected = await fetch(`${api}/pins/${accepted.requestid}`, { headers: { Authorization: "Bearer test-token" } });
  assert.equal(inspected.status, 200);
  assert.deepEqual(await inspected.json(), accepted);
  const storageResponse = await fetch(`${api}/admin/storage`, { headers: { Authorization: "Bearer test-token" } });
  assert.equal(storageResponse.status, 200);
  const storage = await storageResponse.json();
  assert.equal(storage.quotas.admin.capacityBytes, 6000);
  assert.equal(storage.quotas.guests.usedBytes, (await users.findOne({ ownerId: "a" })).volumeBytes);
  assert.ok(storage.repository.storageTargetBytes > 0);
  assert.equal(storage.disks["kubo-volume"].totalBytes, 4096000);
  const nodeResponse = await fetch(`${api}/admin/node`, { headers: { Authorization: "Bearer test-token" } });
  assert.equal(nodeResponse.status, 200);
  const nodeHealth = await nodeResponse.json();
  assert.equal(nodeHealth.pins.pinned, 1);
  assert.equal(nodeHealth.pins.missingRoots, 0);
  availableBlocks = 150n;
  let addCalled = false;
  const originalAdd = kubo.add;
  kubo.add = async (...args) => {
    addCalled = true;
    return originalAdd(...args);
  };
  const blockedForm = new FormData();
  blockedForm.append("file", new Blob(["blocked"]), "blocked.txt");
  assert.equal((await fetch(`${api}/pins`, {
    method: "POST", headers: { Authorization: "Bearer test-token" }, body: blockedForm,
  })).status, 503);
  assert.deepEqual(await readdir(uploadDir), []);
  assert.equal(addCalled, false);
  assert.equal((await fetch(`${api}/pins`, {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
    body: JSON.stringify({ cid: large.cid }),
  })).status, 503);
  const duplicateResponse = await fetch(`${api}/pins`, {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
    body: JSON.stringify({ cid: accepted.cid }),
  });
  assert.equal(duplicateResponse.status, 202);
  assert.equal((await duplicateResponse.json()).requestid, accepted.requestid);
  const removed = await fetch(`${api}/pins/${accepted.requestid}`, {
    method: "DELETE", headers: { Authorization: "Bearer test-token" },
  });
  assert.equal(removed.status, 202);
  assert.deepEqual(await removed.json(), { requestid: accepted.requestid, status: "unpinned" });
  availableBlocks = 1000n;
  assert.deepEqual(await readdir(uploadDir), []);
  const oversizedForm = new FormData();
  oversizedForm.append("file", new Blob([new Uint8Array(129)]), "oversized.txt");
  assert.equal((await fetch(`${api}/pins`, {
    method: "POST", headers: { Authorization: "Bearer test-token" }, body: oversizedForm,
  })).status, 413);
  assert.deepEqual(await readdir(uploadDir), []);
  await users.updateOne({ ownerId: "a" }, { $set: { status: "disabled" } });
  const disabledForm = new FormData();
  disabledForm.append("file", new Blob(["disabled"]), "test.txt");
  assert.equal((await fetch(`${api}/pins`, {
    method: "POST", headers: { Authorization: "Bearer test-token" }, body: disabledForm,
  })).status, 403);
  assert.deepEqual(await readdir(uploadDir), []);
});

test("pin service with isolated MongoDB", { skip: !mongoUri }, async (t) => {
  const parsed = new URL(mongoUri);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error("TEST_MONGO_URI must point to an isolated local MongoDB");
  }
  const client = new MongoClient(mongoUri);
  await client.connect();
  const db = client.db(`copilot_ipfs_test_${crypto.randomUUID().replaceAll("-", "")}`);
  t.after(async () => {
    await db.dropDatabase();
    await client.close();
  });
  const users = db.collection("users");
  const pins = db.collection("pins");
  await t.test("explicit admin capacity updates an existing account", async () => {
    const admins = db.collection("admin_quota_test");
    const update = (defaultCapacity, adminCapacity) => admins.findOneAndUpdate(
      { ownerId: "admin" }, adminOwnerUpdate(defaultCapacity, adminCapacity),
      { upsert: true, returnDocument: "after" }
    );
    assert.equal((await update(1000)).capacityBytes, 1000);
    assert.equal((await update(2000)).capacityBytes, 1000);
    assert.equal((await update(2000, 6000)).capacityBytes, 6000);
    assert.equal((await update(2000, 5000)).capacityBytes, 5000);
  });
  await users.insertMany([
    { ownerId: "admin", status: "active", capacityBytes: 100 },
    { ownerId: "a", status: "active", capacityBytes: 100 },
    { ownerId: "b", status: "active", capacityBytes: 100 },
  ]);
  const pinned = new Set();
  const sizes = { one: 80, two: 40, external: 10, legacy: 25 };
  let failAdd = false;
  let failRemove = false;
  const kubo = {
    async canonicalCid(cid) { return cid === "one-alias" ? "one" : cid; },
    async statCid(cid, max) {
      if (max !== undefined && sizes[cid] > max) throw new KuboError("Pin exceeds the allowed size", 413);
      return { cid, size: sizes[cid] };
    },
    async isPinned(cid) { return pinned.has(cid); },
    async isDirectlyPinned() { return false; },
    async recursivePinRoots() { return [...pinned]; },
    async pinAdd(cid) {
      pinned.add(cid);
      if (failAdd) { failAdd = false; throw new Error("connection lost after add"); }
    },
    async pinRemove(cid) {
      pinned.delete(cid);
      if (failRemove) { failRemove = false; throw new Error("connection lost after remove"); }
    },
  };
  const service = createPinService({ users, pins, kubo, maxPinBytes: 100, maxDagBlocks: 100000, guestCapacityBytes: 200, diskGuard: allowDiskGuard });
  await service.initialize();

  await t.test("new guest's configured quota is enforced", async () => {
    const guestService = createPinService({
      users, pins, kubo, maxPinBytes: 100, maxDagBlocks: 100000,
      guestCapacityBytes: 200, guestAccountCapacityBytes: 50, diskGuard: allowDiskGuard,
    });
    const ownerId = `guest_${crypto.randomUUID()}`;
    assert.deepEqual(await guestService.provisionGuest(ownerId), { ownerId, capacityBytes: 50 });
    await assert.rejects(guestService.create(ownerId, "one", "too large"), { status: 413 });
    const pin = await guestService.create(ownerId, "two", "fits");
    await guestService.remove(ownerId, pin.requestid);
    await users.deleteOne({ ownerId });
  });

  await t.test("storage summary rejects invalid admin capacity", async () => {
    await users.updateOne({ ownerId: "admin" }, { $set: { capacityBytes: 0 } });
    await assert.rejects(service.storageSummary(), /Invalid storage capacity for admin/);
    await users.updateOne({ ownerId: "admin" }, { $set: { capacityBytes: 100 } });
  });

  await t.test("quota and duplicate CIDs are safe under concurrent requests", async () => {
    const queue = createMutationQueue();
    const change = async (cid) => {
      const release = await queue.acquire();
      try { return await service.create("a", cid, cid); } finally { release(); }
    };
    const [one, two] = await Promise.allSettled([change("one"), change("two")]);
    assert.equal(one.status, "fulfilled");
    assert.equal(two.status, "rejected");
    assert.equal(two.reason.status, 413);
    const duplicate = await change("one-alias");
    assert.equal(duplicate.requestid, one.value.requestid);
    assert.equal((await users.findOne({ ownerId: "a" })).volumeBytes, 80);
  });

  await t.test("deleting a shared pin preserves the other owner's content", async () => {
    const first = await pins.findOne({ ownerId: "a", canonicalCid: "one" });
    const second = await service.create("b", "one", "one");
    await service.remove("a", first.requestId);
    assert.equal(pinned.has("one"), true);
    await service.remove("b", second.requestid);
    assert.equal(pinned.has("one"), false);
  });

  await t.test("guest budget is shared while admin capacity remains separate", async () => {
    const restricted = createPinService({ users, pins, kubo, maxPinBytes: 100, maxDagBlocks: 100000, guestCapacityBytes: 100, diskGuard: allowDiskGuard });
    const guest = await restricted.create("a", "one", "one");
    const duplicate = await restricted.create("a", "one-alias", "duplicate");
    assert.equal(duplicate.requestid, guest.requestid);
    await assert.rejects(restricted.create("b", "two", "two"), { status: 413 });
    await assert.rejects(restricted.create("b", "one", "shared root"), { status: 413 });
    const admin = await restricted.create("admin", "one", "own art");
    assert.deepEqual(await restricted.storageSummary(), {
      admin: { usedBytes: 80, capacityBytes: 100 },
      guests: { usedBytes: 80, capacityBytes: 100 },
    });
    await restricted.remove("a", guest.requestid);
    assert.equal(pinned.has("one"), true);
    const otherGuest = await restricted.create("b", "two", "two");
    await restricted.remove("b", otherGuest.requestid);
    await restricted.remove("admin", admin.requestid);
    assert.equal(pinned.has("one"), false);
  });

  await t.test("concurrent guests cannot exceed their shared budget", async () => {
    const restricted = createPinService({ users, pins, kubo, maxPinBytes: 100, maxDagBlocks: 100000, guestCapacityBytes: 100, diskGuard: allowDiskGuard });
    const queue = createMutationQueue();
    const change = async (ownerId, cid) => {
      const release = await queue.acquire();
      try { return await restricted.create(ownerId, cid, cid); } finally { release(); }
    };
    const [first, second] = await Promise.allSettled([change("a", "one"), change("b", "two")]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.status, "rejected");
    assert.equal(second.reason.status, 413);
    await restricted.remove("a", first.value.requestid);
  });

  await t.test("pre-existing Kubo pins are never removed", async () => {
    pinned.add("external");
    const record = await service.create("a", "external", "external");
    await service.remove("a", record.requestid);
    assert.equal(pinned.has("external"), true);
  });

  await t.test("recovers when Kubo succeeds but the connection fails", async () => {
    failAdd = true;
    await assert.rejects(service.create("a", "two", "two"), /connection lost after add/);
    const failedPin = await pins.findOne({ ownerId: "a", canonicalCid: "two" });
    assert.equal(failedPin.status, "pinning");
    assert.ok(failedPin.lastFailureAt instanceof Date);
    assert.equal((await service.healthSummary()).failedPending, 1);
    await service.initialize();
    const record = await pins.findOne({ ownerId: "a", canonicalCid: "two" });
    assert.equal(record.status, "pinned");
    assert.equal(record.lastFailureAt, undefined);
    failRemove = true;
    await assert.rejects(service.remove("a", record.requestId), /connection lost after remove/);
    assert.ok((await pins.findOne({ _id: record._id })).lastFailureAt instanceof Date);
    assert.equal((await service.healthSummary()).failedPending, 1);
    await service.initialize();
    assert.equal(await pins.findOne({ _id: record._id }), null);
    assert.equal((await users.findOne({ ownerId: "a" })).volumeBytes, 0);
  });

  await t.test("health compares unique recorded roots without modifying pins", async () => {
    const one = await service.create("a", "one", "one");
    const shared = await service.create("b", "one", "one");
    pinned.delete("one");
    const snapshot = await service.healthSummary();
    assert.equal(snapshot.pinned, 2);
    assert.equal(snapshot.missingRoots, 1);
    assert.equal(snapshot.extraRoots, 1);
    assert.equal(pinned.has("one"), false);
    pinned.add("one");
    await service.remove("a", one.requestid);
    await service.remove("b", shared.requestid);
  });

  await t.test("retries quota updates before finalizing interrupted changes", async () => {
    let failUpdate = true;
    const failingUsers = {
      findOne: (...args) => users.findOne(...args),
      updateOne: (...args) => {
        if (failUpdate) {
          failUpdate = false;
          throw new Error("quota update failed");
        }
        return users.updateOne(...args);
      },
    };
    const recovering = createPinService({
      users: failingUsers, pins, kubo, maxPinBytes: 100, maxDagBlocks: 100000, guestCapacityBytes: 100, diskGuard: allowDiskGuard,
    });
    await assert.rejects(recovering.create("a", "two", "two"), /quota update failed/);
    assert.equal((await pins.findOne({ ownerId: "a", canonicalCid: "two" })).status, "pinning");
    const record = await recovering.create("a", "two", "two");
    assert.equal((await users.findOne({ ownerId: "a" })).volumeBytes, 40);
    failUpdate = true;
    await assert.rejects(recovering.remove("a", record.requestid), /quota update failed/);
    assert.equal((await pins.findOne({ requestId: record.requestid })).status, "deleting");
    await assert.rejects(recovering.remove("a", record.requestid), { status: 404 });
    assert.equal(await pins.findOne({ requestId: record.requestid }), null);
    assert.equal((await users.findOne({ ownerId: "a" })).volumeBytes, 0);
  });

  await t.test("legacy pin sizes are measured and existing Kubo pins are preserved", async () => {
    pinned.add("legacy");
    await pins.insertOne({
      requestId: "legacy-request",
      ownerId: "a",
      cid: "legacy",
      name: "legacy",
      status: "pinned",
      sizeBytes: 1,
      createdAt: new Date(),
    });
    await service.initialize();
    assert.equal((await users.findOne({ ownerId: "a" })).volumeBytes, 25);
    await service.remove("a", "legacy-request");
    assert.equal(pinned.has("legacy"), true);
  });

  await t.test("duplicate legacy CID aliases stop migration without changing records", async () => {
    const duplicates = db.collection("duplicate_pins");
    await duplicates.insertMany([
      { requestId: "first", ownerId: "a", cid: "one", status: "pinned", sizeBytes: 1 },
      { requestId: "second", ownerId: "a", cid: "one-alias", status: "pinned", sizeBytes: 1 },
    ]);
    const migration = createPinService({ users, pins: duplicates, kubo, maxPinBytes: 100, maxDagBlocks: 100000, guestCapacityBytes: 100, diskGuard: allowDiskGuard });
    await assert.rejects(migration.initialize(), /Duplicate existing pins/);
    const records = await duplicates.find({}).toArray();
    assert.equal(records.length, 2);
    assert.ok(records.every((record) => record.canonicalCid === undefined && record.sizeBytes === 1));
  });
});
