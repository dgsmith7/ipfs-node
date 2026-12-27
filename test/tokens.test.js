import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient, ObjectId } from "mongodb";
import { createApp } from "../src/app.js";
import { KuboError } from "../src/kubo.js";
import { createPinService, PinError } from "../src/pins.js";

const mongoUri = process.env.TEST_MONGO_URI;

test("API token lifecycle and scope isolation", { skip: !mongoUri }, async (t) => {
  if (!["127.0.0.1", "localhost"].includes(new URL(mongoUri).hostname)) {
    throw new Error("TEST_MONGO_URI must point to an isolated local MongoDB");
  }
  const client = new MongoClient(mongoUri);
  await client.connect();
  const db = client.db(`copilot_ipfs_test_${crypto.randomUUID().replaceAll("-", "")}`);
  const uploadDir = await mkdtemp(join(tmpdir(), "copilot-ipfs-tokens-"));
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await db.dropDatabase();
    await client.close();
    await rm(uploadDir, { recursive: true, force: true });
  });
  const apiTokens = db.collection("api_tokens");
  const users = db.collection("users");
  const pins = db.collection("pins");
  const tokenHash = (token) => crypto.createHash("sha256").update(token).digest("hex");
  await users.createIndex({ ownerId: 1 }, { unique: true });
  await users.insertMany([
    { ownerId: "admin", status: "active" },
    { ownerId: "a", status: "active" },
    { ownerId: "b", status: "active" },
    { ownerId: "held", status: "disabled" },
  ]);
  const bootstrap = await apiTokens.insertMany([
    { name: "initial-admin-token", ownerId: "a", tokenHash: tokenHash("admin-key"), scopes: ["admin"] },
    { name: "manager", ownerId: "a", tokenHash: tokenHash("manager-key"), scopes: ["tokens:manage", "pins:read"] },
    { name: "other", ownerId: "b", tokenHash: tokenHash("other-key"), scopes: ["admin"] },
    { name: "held", ownerId: "held", tokenHash: tokenHash("held-key"), scopes: ["tokens:manage"] },
    { name: "base64", ownerId: "a", tokenHash: tokenHash("base+64/token=="), scopes: ["pins:read"] },
    { name: "root", ownerId: "admin", tokenHash: tokenHash("root-key"), scopes: ["admin"] },
  ]);
  const pinService = {
    async requireActiveOwner(ownerId) {
      const owner = await users.findOne({ ownerId, status: "active" });
      if (!owner) throw new PinError("Account is not active", 403);
      return owner;
    },
    publicPin(record) { return { requestid: record.requestId }; },
    async storageSummary() {
      return { admin: { usedBytes: 5, capacityBytes: 10 }, guests: { usedBytes: 2, capacityBytes: 5 } };
    },
    async healthSummary() {
      return { pinned: 1, pinning: 0, deleting: 0, failedPending: 0, missingRoots: 0, extraRoots: 1 };
    },
    async diskSummary() {
      return {
        "kubo-volume": { totalBytes: 1000, availableBytes: 250, usedPercent: 75 },
        "upload-filesystem": { totalBytes: 2000, availableBytes: 1000, usedPercent: 50 },
      };
    },
  };
  const kubo = {
    async repoStat() { return { sizeBytes: 20, storageTargetBytes: 100 }; },
    async peerId() { return `12D3KooW${"a".repeat(44)}`; },
    async nodeStats() { return { peerCount: 0 }; },
  };
  const guestService = createPinService({
    users, pins, kubo, maxPinBytes: 100, maxDagBlocks: 100, guestCapacityBytes: 2000000000,
    guestAccountCapacityBytes: 250000000, diskGuard: { async requireSpace() {} },
  });
  pinService.provisionGuest = (ownerId) => guestService.provisionGuest(ownerId);
  pinService.accountSummary = (ownerId) => guestService.accountSummary(ownerId);
  pinService.guestSummary = (ownerId) => guestService.guestSummary(ownerId);
  pinService.setGuestAccess = (...args) => guestService.setGuestAccess(...args);
  pinService.setGuestCapacity = (...args) => guestService.setGuestCapacity(...args);
  const warnings = [];
  const app = await createApp({
    mongo: client, mongoDbName: db.databaseName, apiTokens, pins, kubo,
    pinService, maxUploadBytes: 100, logger: { error() {}, warn(...args) { warnings.push(args); } }, tokenHash, uploadDir,
  });
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, token, options = {}) => fetch(`${base}${path}`, {
    ...options,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const create = (token, body) => request("/tokens", token, { method: "POST", body: JSON.stringify(body) });

  const identity = await request("/health/node-info");
  assert.equal(identity.status, 200);
  assert.equal(identity.headers.get("cache-control"), "no-store");
  assert.deepEqual(await identity.json(), { peerId: `12D3KooW${"a".repeat(44)}` });
  kubo.peerId = async () => { throw new Error("private Kubo failure"); };
  const identityFailure = await request("/health/node-info");
  assert.equal(identityFailure.status, 503);
  assert.deepEqual(await identityFailure.json(), { error: "Node identity unavailable" });
  assert.equal(warnings.length, 1);

  assert.equal((await request("/tokens")).status, 401);
  assert.equal((await request("/pins", "base+64/token==")).status, 200);
  assert.equal((await request("/admin/storage")).status, 401);
  assert.equal((await request("/admin/storage", "manager-key")).status, 403);
  assert.equal((await request("/admin/node")).status, 401);
  assert.equal((await request("/admin/node", "manager-key")).status, 403);
  const storage = await request("/admin/storage", "admin-key");
  assert.equal(storage.status, 200);
  assert.equal(storage.headers.get("cache-control"), "no-store");
  assert.deepEqual(await storage.json(), {
    quotas: { admin: { usedBytes: 5, capacityBytes: 10 }, guests: { usedBytes: 2, capacityBytes: 5 } },
    repository: { sizeBytes: 20, storageTargetBytes: 100 },
    disks: {
      "kubo-volume": { totalBytes: 1000, availableBytes: 250, usedPercent: 75 },
      "upload-filesystem": { totalBytes: 2000, availableBytes: 1000, usedPercent: 50 },
    },
  });
  const monitorResponse = await create("admin-key", { name: "portal monitor", scopes: ["admin:storage:read"] });
  assert.equal(monitorResponse.status, 201);
  const monitor = await monitorResponse.json();
  assert.equal((await request("/admin/storage", monitor.token)).status, 200);
  const node = await request("/admin/node", monitor.token);
  assert.equal(node.status, 200);
  assert.equal(node.headers.get("cache-control"), "no-store");
  assert.deepEqual(await node.json(), {
    node: { peerCount: 0 },
    pins: { pinned: 1, pinning: 0, deleting: 0, failedPending: 0, missingRoots: 0, extraRoots: 1 },
  });
  assert.equal((await request("/tokens", monitor.token)).status, 403);
  assert.equal((await request("/pins", monitor.token)).status, 403);
  assert.equal((await create("manager-key", { name: "monitor", scopes: ["admin:storage:read"] })).status, 403);
  const combined = await (await create("admin-key", {
    name: "combined", scopes: ["tokens:manage", "admin:storage:read"],
  })).json();
  assert.equal((await create(combined.token, { name: "delegated monitor", scopes: ["admin:storage:read"] })).status, 403);
  await users.updateOne({ ownerId: "a" }, { $set: { status: "disabled" } });
  assert.equal((await request("/admin/storage", monitor.token)).status, 403);
  await users.updateOne({ ownerId: "a" }, { $set: { status: "active" } });
  assert.equal((await request(`/tokens/${monitor.id}`, "admin-key", { method: "DELETE" })).status, 204);
  assert.equal((await request("/admin/storage", monitor.token)).status, 401);
  kubo.repoStat = async () => { throw new KuboError("Kubo unavailable"); };
  assert.equal((await request("/admin/storage", "admin-key")).status, 502);
  assert.equal((await create("admin-key", { name: " ", scopes: ["pins:read"] })).status, 400);
  assert.equal((await create("admin-key", { name: "initial-admin-token", scopes: ["pins:read"] })).status, 400);
  assert.equal((await create("admin-key", { name: "bad", scopes: ["admin"] })).status, 400);
  assert.equal((await create("admin-key", { name: "bad", scopes: ["pins:read", "pins:read"] })).status, 400);
  assert.equal((await create("held-key", { name: "held", scopes: ["tokens:manage"] })).status, 403);
  assert.equal((await request("/tokens", "held-key")).status, 403);
  assert.equal((await create("manager-key", { name: "escalate", scopes: ["pins:write"] })).status, 403);

  const guestId = `guest_${crypto.randomUUID()}`;
  const provision = (token, ownerId = guestId, body) =>
    request(`/admin/guests/${ownerId}`, token, { method: "PUT", ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await provision()).status, 401);
  assert.equal((await provision("admin-key")).status, 403);
  assert.equal((await create("admin-key", { name: "bad provisioner", scopes: ["guests:provision"] })).status, 403);
  const provisionTokenResponse = await create("root-key", { name: "portal provisioner", scopes: ["guests:provision"] });
  assert.equal(provisionTokenResponse.status, 201);
  const provisionToken = await provisionTokenResponse.json();
  const combinedProvisionToken = await (await create("root-key", {
    name: "combined provisioner", scopes: ["guests:provision", "tokens:manage"],
  })).json();
  assert.equal((await create(combinedProvisionToken.token, {
    name: "delegated provisioner", scopes: ["guests:provision"],
  })).status, 403);
  assert.equal((await request("/tokens", provisionToken.token)).status, 403);
  assert.equal((await request("/pins", provisionToken.token)).status, 403);
  assert.equal((await request("/admin/storage", provisionToken.token)).status, 403);
  assert.equal((await provision(provisionToken.token, "admin")).status, 400);
  assert.equal((await provision(provisionToken.token, guestId, { capacityBytes: 9999999999 })).status, 400);
  const occupiedId = `guest_${crypto.randomUUID()}`;
  await users.insertOne({ ownerId: occupiedId, status: "active", capacityBytes: 100 });
  assert.equal((await provision(provisionToken.token, occupiedId)).status, 409);
  const concurrentProvisioning = await Promise.all(Array.from({ length: 5 }, () => provision(provisionToken.token)));
  assert.ok(concurrentProvisioning.every((response) => response.status === 200));
  assert.equal(concurrentProvisioning[0].headers.get("cache-control"), "no-store");
  assert.deepEqual(await concurrentProvisioning[0].json(), { ownerId: guestId, capacityBytes: 250000000 });
  assert.equal(await users.countDocuments({ ownerId: guestId }), 1);
  await users.updateOne({ ownerId: guestId }, { $set: { capacityBytes: 123 } });
  assert.deepEqual(await (await provision(provisionToken.token)).json(), { ownerId: guestId, capacityBytes: 123 });
  await users.updateOne({ ownerId: guestId }, { $set: { status: "disabled" } });
  assert.equal((await provision(provisionToken.token)).status, 409);
  assert.equal((await users.findOne({ ownerId: guestId })).status, "disabled");
  await users.updateOne({ ownerId: "admin" }, { $set: { status: "disabled" } });
  assert.equal((await provision(provisionToken.token, `guest_${crypto.randomUUID()}`)).status, 403);
  await users.updateOne({ ownerId: "admin" }, { $set: { status: "active" } });
  assert.equal((await request(`/tokens/${provisionToken.id}`, "root-key", { method: "DELETE" })).status, 204);
  assert.equal((await provision(provisionToken.token)).status, 401);

  assert.equal((await create("admin-key", { name: "portal", scopes: ["guests:portal"] })).status, 403);
  assert.equal((await create("root-key", { name: "combined", scopes: ["guests:portal", "pins:read"] })).status, 403);
  const portal = await (await create("root-key", { name: "portal", scopes: ["guests:portal"] })).json();
  assert.equal((await request("/pins", portal.token)).status, 403);
  assert.equal((await request("/account", portal.token)).status, 403);
  assert.equal((await request("/admin/storage", portal.token)).status, 403);
  const otherGuestId = `guest_${crypto.randomUUID()}`;
  await users.updateOne({ ownerId: guestId }, { $set: { status: "active" } });
  await guestService.provisionGuest(otherGuestId);
  await pins.insertMany([
    { ownerId: guestId, requestId: "guest-pin", status: "pinned", sizeBytes: 12, createdAt: new Date() },
    { ownerId: otherGuestId, requestId: "other-guest-pin", status: "pinned", sizeBytes: 20, createdAt: new Date() },
  ]);
  const guestRequest = (path, ownerId = guestId, options = {}) => request(path, portal.token, {
    ...options, headers: { "X-Guest-Owner": ownerId },
  });
  assert.equal((await guestRequest("/pins", "admin")).status, 400);
  assert.equal((await request("/pins", "root-key", { headers: { "X-Guest-Owner": guestId } })).status, 403);
  assert.deepEqual((await (await guestRequest("/pins")).json()).results, [{ requestid: "guest-pin" }]);
  const account = await guestRequest("/account");
  assert.equal(account.headers.get("cache-control"), "no-store");
  assert.deepEqual(await account.json(), { usedBytes: 12, capacityBytes: 123 });
  const guestTokenResponse = await guestRequest("/tokens", guestId, {
    method: "POST", body: JSON.stringify({ name: "factory", scopes: ["pins:read", "pins:write"] }),
  });
  assert.equal(guestTokenResponse.status, 201);
  const guestToken = await guestTokenResponse.json();
  assert.equal((await apiTokens.findOne({ _id: new ObjectId(guestToken.id) })).ownerId, guestId);
  assert.equal((await create("admin-key", { name: "manager", scopes: ["guests:manage"] })).status, 403);
  assert.equal((await create("root-key", { name: "combined", scopes: ["guests:manage", "pins:read"] })).status, 403);
  const management = await (await create("root-key", { name: "guest manager", scopes: ["guests:manage"] })).json();
  const managementPath = `/admin/guest-management/${guestId}`;
  assert.equal((await request(managementPath, portal.token)).status, 403);
  assert.equal((await request(managementPath, guestToken.token)).status, 403);
  assert.equal((await request("/admin/guest-management/admin", management.token)).status, 400);
  assert.equal((await request("/pins", management.token)).status, 403);
  assert.equal((await request("/tokens", management.token)).status, 403);
  assert.deepEqual(await (await request(managementPath, management.token)).json(), {
    ownerId: guestId, status: "active", accessRevision: 0, capacityBytes: 123, usedBytes: 12,
  });
  const change = (path, body) => request(`${managementPath}/${path}`, management.token, {
    method: "PUT", body: JSON.stringify(body),
  });
  assert.equal((await change("quota", { expectedBytes: 123, capacityBytes: 10 })).status, 200);
  assert.equal((await change("quota", { expectedBytes: 123, capacityBytes: 10 })).status, 200);
  assert.equal((await change("quota", { expectedBytes: 123, capacityBytes: 20 })).status, 409);
  assert.equal((await change("access", { status: "disabled", revision: 1 })).status, 200);
  assert.equal((await change("access", { status: "disabled", revision: 1 })).status, 200);
  assert.equal((await request("/pins", guestToken.token)).status, 403);
  assert.equal(await pins.countDocuments({ ownerId: guestId }), 1);
  assert.equal((await change("access", { status: "active", revision: 2 })).status, 200);
  assert.equal((await change("access", { status: "disabled", revision: 1 })).status, 409);
  assert.equal((await request("/pins", guestToken.token)).status, 200);
  assert.equal((await change("access", { status: "active", revision: 0 })).status, 400);
  assert.equal((await guestRequest(`/tokens/${guestToken.id}`, otherGuestId, { method: "DELETE" })).status, 404);
  assert.equal((await guestRequest("/admin/storage")).status, 403);
  assert.equal((await guestRequest(`/admin/guests/${otherGuestId}`, guestId, { method: "PUT" })).status, 403);
  assert.equal((await guestRequest("/tokens", guestId, {
    method: "POST", body: JSON.stringify({ name: "escalate", scopes: ["guests:portal"] }),
  })).status, 403);
  await users.updateOne({ ownerId: guestId }, { $set: { status: "disabled" } });
  assert.equal((await guestRequest("/pins")).status, 403);
  assert.equal((await request("/pins", guestToken.token)).status, 403);
  assert.equal((await request("/account", guestToken.token)).status, 403);
  assert.equal((await request("/pins/guest-pin", guestToken.token, { method: "DELETE" })).status, 403);
  await users.updateOne({ ownerId: guestId }, { $set: { status: "active" } });
  assert.equal((await request("/pins", guestToken.token)).status, 200);
  await users.updateOne({ ownerId: "admin" }, { $set: { status: "disabled" } });
  assert.equal((await guestRequest("/pins", otherGuestId)).status, 403);
  await users.updateOne({ ownerId: "admin" }, { $set: { status: "active" } });
  assert.equal((await request(`/tokens/${portal.id}`, "root-key", { method: "DELETE" })).status, 204);
  assert.equal((await guestRequest("/pins", otherGuestId)).status, 401);

  const created = await create("admin-key", { name: "NFT factory", scopes: ["pins:read"] });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("cache-control"), "no-store");
  const readToken = await created.json();
  assert.equal(readToken.name, "NFT factory");
  assert.ok(readToken.token);
  const stored = await apiTokens.findOne({ tokenHash: tokenHash(readToken.token) });
  assert.equal(stored.ownerId, "a");
  assert.equal(stored.token, undefined);
  assert.equal((await request("/pins", readToken.token)).status, 200);
  assert.equal((await request("/pins", readToken.token, { method: "POST", body: "{}" })).status, 403);
  assert.equal((await request("/tokens", readToken.token)).status, 403);

  const writeResponse = await create("admin-key", { name: "legacy writer", scopes: ["pins:write"] });
  const writer = await writeResponse.json();
  assert.equal((await request("/pins", writer.token)).status, 200);
  const delegated = await create("manager-key", { name: "delegated reader", scopes: ["pins:read"] });
  assert.equal(delegated.status, 201);

  const listing = await (await request("/tokens", "admin-key")).json();
  assert.ok(listing.results.some((item) => item.id === readToken.id));
  assert.ok(listing.results.every((item) => !("token" in item) && !("tokenHash" in item)));
  const otherListing = await (await request("/tokens", "other-key")).json();
  assert.ok(otherListing.results.every((item) => item.id !== readToken.id));
  assert.equal((await request(`/tokens/${readToken.id}`, "other-key", { method: "DELETE" })).status, 404);
  assert.equal((await request(`/tokens/${bootstrap.insertedIds[0]}`, "manager-key", { method: "DELETE" })).status, 404);
  assert.equal((await request("/tokens/not-an-id", "admin-key", { method: "DELETE" })).status, 404);
  assert.equal((await request(`/tokens/${readToken.id}`, "admin-key", { method: "DELETE" })).status, 204);
  assert.equal((await request("/pins", readToken.token)).status, 401);
  assert.equal((await request("/pins", writer.token)).status, 200);
  assert.equal((await request(`/tokens/${readToken.id}`, "admin-key", { method: "DELETE" })).status, 404);

  await apiTokens.insertMany(Array.from({ length: 101 }, (_, index) => ({
    ownerId: "a", name: `additional-${index}`, tokenHash: tokenHash(`additional-${index}`),
    scopes: ["pins:read"], revoked: false, createdAt: new Date(),
  })));
  const firstPage = await (await request("/tokens", "admin-key")).json();
  assert.equal(firstPage.count, 100);
  assert.ok(firstPage.next);
  const secondPage = await (await request(`/tokens?before=${firstPage.next}`, "admin-key")).json();
  assert.equal(secondPage.next, null);
  assert.equal(new Set([...firstPage.results, ...secondPage.results].map((item) => item.id)).size, 109);
  assert.ok(secondPage.results.some((item) => item.id === bootstrap.insertedIds[0].toString()));
  assert.equal((await request("/tokens?before=invalid", "admin-key")).status, 400);

  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  await pins.insertMany([
    ...Array.from({ length: 205 }, (_, index) => ({
      ownerId: "a", requestId: `pin-${index}`,
      createdAt: new Date(timestamp.getTime() + (index >= 150 ? 1000 : 0)),
    })),
    { ownerId: "b", requestId: "other-owner-pin", createdAt: timestamp },
  ]);
  const pinPage1 = await (await request("/pins", "manager-key")).json();
  assert.equal(pinPage1.count, 100);
  assert.ok(pinPage1.next);
  assert.ok(pinPage1.results.slice(0, 55).every((item) => Number(item.requestid.slice(4)) >= 150));
  await pins.deleteOne({ ownerId: "a", requestId: pinPage1.results.at(-1).requestid });
  const pinPage2 = await (await request(`/pins?before=${encodeURIComponent(pinPage1.next)}`, "manager-key")).json();
  assert.equal(pinPage2.count, 100);
  const pinPage3 = await (await request(`/pins?before=${encodeURIComponent(pinPage2.next)}`, "manager-key")).json();
  assert.equal(pinPage3.count, 5);
  assert.equal(pinPage3.next, null);
  const ids = [...pinPage1.results, ...pinPage2.results, ...pinPage3.results].map((item) => item.requestid);
  assert.equal(new Set(ids).size, 205);
  assert.equal(ids.includes("other-owner-pin"), false);
  assert.equal((await request("/pins?before=invalid", "manager-key")).status, 400);
  assert.equal((await request("/pins?before=2026-02-30T00%3A00%3A00.000Z_000000000000000000000000", "manager-key")).status, 400);
  assert.equal((await request("/pins?before=a&before=b", "manager-key")).status, 400);
  const otherPins = await (await request("/pins", "other-key")).json();
  assert.deepEqual(otherPins.results, [{ requestid: "other-owner-pin" }]);
  assert.equal(otherPins.next, null);
});
