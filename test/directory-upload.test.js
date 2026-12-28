import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { createApp } from "../src/app.js";
import { createKuboClient } from "../src/kubo.js";
import { createPinService, PinError } from "../src/pins.js";

async function setup(t, maxUploadBytes = 10) {
  const dir = await mkdtemp(join(tmpdir(), "ipfs-directory-test-"));
  const added = [];
  let blocked = false;
  let failure = false;
  let gate;
  const pinService = {
    async requireActiveOwner() {},
    async requirePinCapacity() { if (blocked) throw new PinError("Disk full", 503); },
    async create(ownerId, cid, name) {
      if (failure) throw new PinError("Quota exceeded", 413);
      if (gate) {
        const pending = gate;
        gate = undefined;
        pending.started();
        await pending.wait;
      }
      return { ownerId, cid, name, status: "pinned", requestid: "test" };
    },
  };
  const app = await createApp({
    mongo: {}, mongoDbName: "test",
    apiTokens: {
      async findOne({ tokenHash }) {
        if (tokenHash === "writer") return { _id: 1, ownerId: "artist", scopes: ["pins:write"] };
        if (tokenHash === "reader") return { _id: 2, ownerId: "artist", scopes: ["pins:read"] };
        return null;
      },
      async updateOne() {},
    },
    pins: {}, pinService,
    kubo: {
      async addDirectory(files) {
        added.push(await Promise.all(files.map(async (file) => [file.originalname, await readFile(file.path, "utf8")])));
        return { cid: "directory-root" };
      },
    },
    maxUploadBytes, logger: { error() {}, warn() {} }, tokenHash: (token) => token, uploadDir: dir,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (entries, token = "writer", name, signal) => {
    const form = new FormData();
    for (const [path, content] of entries) form.append("files", new Blob([content]), encodeURIComponent(path));
    if (name !== undefined) form.append("name", name);
    return fetch(`${base}/pins/directory`, {
      method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: form, signal,
    });
  };
  return {
    dir, base, send, added,
    block() { blocked = true; },
    failPin() { failure = true; },
    holdPin() {
      let started;
      let finish;
      const entered = new Promise((resolve) => { started = resolve; });
      const wait = new Promise((resolve) => { finish = resolve; });
      gate = { started, wait };
      return { entered, finish };
    },
  };
}

test("directory upload preserves nested paths and uses the ordinary pin service", async (t) => {
  const context = await setup(t);
  const response = await context.send([["1.json", "one"], ["nested/7.json", "seven"]], "writer", "metadata");
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    ownerId: "artist", cid: "directory-root", name: "metadata", status: "pinned", requestid: "test",
  });
  assert.deepEqual(context.added, [[["1.json", "one"], ["nested/7.json", "seven"]]]);
  assert.deepEqual(await readdir(context.dir), []);
  assert.equal((await context.send([["a", "12345"], ["b", "12345"]])).status, 202);
});

test("directory upload enforces permissions, paths, aggregate size and cleanup", async (t) => {
  const context = await setup(t);
  assert.equal((await context.send([["1.json", "one"]], null)).status, 401);
  assert.equal((await context.send([["1.json", "one"]], "reader")).status, 403);
  for (const paths of [
    [["../bad", "a"]], [["/absolute", "a"]], [["C:/absolute", "a"]], [["a\\b", "a"]], [["a/./b", "a"]],
    [["a", "a"], ["a", "b"]], [["a", "a"], ["a/b", "b"]], [["a/b", "a"], ["a", "b"]],
  ]) {
    assert.equal((await context.send(paths)).status, 400, JSON.stringify(paths));
    assert.deepEqual(await readdir(context.dir), []);
  }
  assert.equal((await context.send([["a", "12345"], ["b", "123456"]])).status, 413);
  assert.deepEqual(await readdir(context.dir), []);
  assert.equal((await context.send([["a", "a"]], "writer", " ")).status, 400);
  assert.equal((await context.send([])).status, 400);
  context.failPin();
  assert.equal((await context.send([["a", "123"]])).status, 413);
  assert.deepEqual(await readdir(context.dir), []);
  context.block();
  assert.equal((await context.send([["a", "123"]])).status, 503);
  assert.deepEqual(await readdir(context.dir), []);
});

test("interrupted directory uploads remove partial files and release the queue", async (t) => {
  const context = await setup(t, 100000);
  await new Promise((resolve) => {
    const req = request(`${context.base}/pins/directory`, {
      method: "POST",
      headers: { Authorization: "Bearer writer", "Content-Type": "multipart/form-data; boundary=example" },
    });
    req.on("error", resolve);
    req.write('--example\r\nContent-Disposition: form-data; name="files"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\npartial');
    setTimeout(() => req.destroy(), 100);
  });
  for (let i = 0; i < 50 && (await readdir(context.dir)).length; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(await readdir(context.dir), []);
  assert.equal((await context.send([["b.txt", "ok"]])).status, 202);
});

test("a disconnect after pinning begins still finishes cleanup and releases the queue", async (t) => {
  const context = await setup(t);
  const gate = context.holdPin();
  const controller = new AbortController();
  const response = context.send([["a", "data"]], "writer", undefined, controller.signal);
  await gate.entered;
  controller.abort();
  await assert.rejects(response, { name: "AbortError" });
  gate.finish();
  assert.equal((await context.send([["b", "ok"]])).status, 202);
  assert.deepEqual(await readdir(context.dir), []);
});

test("directory upload accepts 1,000 files but rejects more", async (t) => {
  const context = await setup(t);
  const files = Array.from({ length: 1000 }, (_, index) => [`${index}.json`, ""]);
  assert.equal((await context.send(files)).status, 202);
  assert.equal((await context.send([...files, ["extra.json", ""]])).status, 413);
  assert.deepEqual(await readdir(context.dir), []);
});

test("directory root resolves its files and retains quota and recovery behavior with isolated services", {
  skip: !process.env.TEST_MONGO_URI || !process.env.TEST_KUBO_URL,
}, async (t) => {
  for (const address of [process.env.TEST_MONGO_URI, process.env.TEST_KUBO_URL]) {
    if (!["127.0.0.1", "localhost"].includes(new URL(address).hostname)) {
      throw new Error("Test services must be isolated and local");
    }
  }
  const client = new MongoClient(process.env.TEST_MONGO_URI);
  await client.connect();
  const db = client.db(`directory_test_${randomUUID().replaceAll("-", "")}`);
  const dir = await mkdtemp(join(tmpdir(), "ipfs-directory-integration-"));
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.dropDatabase();
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const users = db.collection("users");
  const pins = db.collection("pins");
  const apiTokens = db.collection("api_tokens");
  await users.insertOne({ ownerId: "artist", status: "active", capacityBytes: 10000 });
  await apiTokens.insertOne({ ownerId: "artist", tokenHash: "writer", scopes: ["pins:write"] });
  const kubo = createKuboClient(process.env.TEST_KUBO_URL, process.env.TEST_KUBO_TOKEN);
  const service = createPinService({
    users, pins, kubo, maxPinBytes: 10000, maxDagBlocks: 1000, guestCapacityBytes: 10000,
    diskGuard: { async requireSpace() {} },
  });
  await service.initialize();
  const app = await createApp({
    mongo: client, mongoDbName: db.databaseName, apiTokens, pins, kubo, pinService: service,
    maxUploadBytes: 1000, logger: { error() {}, warn() {} }, tokenHash: (token) => token, uploadDir: dir,
  });
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const upload = (reverse = false, extra = "") => {
    const form = new FormData();
    const files = [["7.json", `{"token":7}${extra}`], ["sub/1.json", "nested"], ["sub/café %22.json", "special"]];
    for (const [path, content] of reverse ? files.reverse() : files) {
      form.append("files", new Blob([content]), encodeURIComponent(path));
    }
    return fetch(`${base}/pins/directory`, { method: "POST", headers: { Authorization: "Bearer writer" }, body: form });
  };
  const response = await upload();
  assert.equal(response.status, 202, await response.clone().text());
  const pin = await response.json();
  assert.equal(pin.status, "pinned");
  for (const [path, content] of [["7.json", '{"token":7}'], ["sub/1.json", "nested"], ["sub/café %22.json", "special"]]) {
    const url = new URL("/api/v0/cat", process.env.TEST_KUBO_URL);
    url.searchParams.set("arg", `${pin.cid}/${path}`);
    const result = await fetch(url, { method: "POST" });
    assert.equal(result.status, 200);
    assert.equal(await result.text(), content);
  }
  const used = (await users.findOne({ ownerId: "artist" })).volumeBytes;
  assert.ok(used > 0);
  assert.equal(await kubo.isPinned(await kubo.canonicalCid(pin.cid)), true);
  const duplicate = await upload(true);
  assert.equal(duplicate.status, 202);
  assert.equal((await duplicate.json()).requestid, pin.requestid);
  assert.equal((await users.findOne({ ownerId: "artist" })).volumeBytes, used);
  await kubo.pinRemove(await kubo.canonicalCid(pin.cid));
  await service.initialize();
  assert.equal(await kubo.isPinned(await kubo.canonicalCid(pin.cid)), true);
  await service.remove("artist", pin.requestid);
  assert.equal((await users.findOne({ ownerId: "artist" })).volumeBytes, 0);

  await users.updateOne({ ownerId: "artist" }, { $set: { capacityBytes: 1 } });
  assert.equal((await upload(false, "quota")).status, 413);
  assert.equal(await pins.countDocuments({}), 0);
  await users.updateOne({ ownerId: "artist" }, { $set: { capacityBytes: 10000 } });
  const originalPinAdd = kubo.pinAdd;
  kubo.pinAdd = async (cid) => {
    await originalPinAdd(cid);
    throw new Error("simulated interruption after Kubo pin");
  };
  assert.equal((await upload(false, "recovery")).status, 500);
  const pending = await pins.findOne({ status: "pinning" });
  assert.ok(pending);
  kubo.pinAdd = originalPinAdd;
  await service.initialize();
  assert.equal((await pins.findOne({ requestId: pending.requestId })).status, "pinned");
  assert.ok((await users.findOne({ ownerId: "artist" })).volumeBytes > 0);
  await service.remove("artist", pending.requestId);
  assert.deepEqual(await readdir(dir), []);
});
