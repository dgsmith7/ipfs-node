import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import { createPinService } from "../src/pins.js";
import { createMutationQueue } from "../src/mutation-queue.js";
import { createKuboClient, KuboError } from "../src/kubo.js";
import { createApp } from "../src/app.js";

const mongoUri = process.env.TEST_MONGO_URI;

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
  await users.insertOne({ ownerId: "a", status: "active", capacityBytes: 10000 });
  const kubo = createKuboClient(process.env.TEST_KUBO_URL);
  const service = createPinService({ users, pins, kubo, maxPinBytes: 10000, maxDagBlocks: 100000 });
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
  assert.equal((await fetch(directUrl, { method: "POST" })).status, 200);
  assert.equal(await kubo.isDirectlyPinned(directCid), true);
  const directRecord = await service.create("a", directUpload.cid, "direct");
  await service.remove("a", directRecord.requestid);
  assert.equal(await kubo.isPinned(directCid), true);
  await kubo.pinRemove(directCid);

  const emptyRawCid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  const putEmpty = await fetch(`${process.env.TEST_KUBO_URL}/api/v0/block/put?format=raw`, {
    method: "POST",
    body: (() => { const form = new FormData(); form.append("file", new Blob([])); return form; })(),
  });
  assert.equal(putEmpty.status, 200);
  assert.equal((await kubo.statCid(emptyRawCid, 0)).size, 0);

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
  const catUrl = new URL("/api/v0/cat", process.env.TEST_KUBO_URL);
  catUrl.searchParams.set("arg", accepted.cid);
  assert.equal(await (await fetch(catUrl, { method: "POST" })).text(), contents[acceptedIndex]);
  const list = await (await fetch(`${api}/pins`, { headers: { Authorization: "Bearer test-token" } })).json();
  assert.equal(list.count, 1);
  assert.equal((await fetch(`${api}/pins/${accepted.requestid}`, {
    method: "DELETE", headers: { Authorization: "Bearer test-token" },
  })).status, 202);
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
  await users.insertMany([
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
    async pinAdd(cid) {
      pinned.add(cid);
      if (failAdd) { failAdd = false; throw new Error("connection lost after add"); }
    },
    async pinRemove(cid) {
      pinned.delete(cid);
      if (failRemove) { failRemove = false; throw new Error("connection lost after remove"); }
    },
  };
  const service = createPinService({ users, pins, kubo, maxPinBytes: 100, maxDagBlocks: 100000 });
  await service.initialize();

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

  await t.test("pre-existing Kubo pins are never removed", async () => {
    pinned.add("external");
    const record = await service.create("a", "external", "external");
    await service.remove("a", record.requestid);
    assert.equal(pinned.has("external"), true);
  });

  await t.test("recovers when Kubo succeeds but the connection fails", async () => {
    failAdd = true;
    await assert.rejects(service.create("a", "two", "two"), /connection lost after add/);
    assert.equal((await pins.findOne({ ownerId: "a", canonicalCid: "two" })).status, "pinning");
    await service.initialize();
    const record = await pins.findOne({ ownerId: "a", canonicalCid: "two" });
    assert.equal(record.status, "pinned");
    failRemove = true;
    await assert.rejects(service.remove("a", record.requestId), /connection lost after remove/);
    await service.initialize();
    assert.equal(await pins.findOne({ _id: record._id }), null);
    assert.equal((await users.findOne({ ownerId: "a" })).volumeBytes, 0);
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
      users: failingUsers, pins, kubo, maxPinBytes: 100, maxDagBlocks: 100000,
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
    const migration = createPinService({ users, pins: duplicates, kubo, maxPinBytes: 100, maxDagBlocks: 100000 });
    await assert.rejects(migration.initialize(), /Duplicate existing pins/);
    const records = await duplicates.find({}).toArray();
    assert.equal(records.length, 2);
    assert.ok(records.every((record) => record.canonicalCid === undefined && record.sizeBytes === 1));
  });
});
