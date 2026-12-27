import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createKuboClient } from "../src/kubo.js";

test("peer identity exposes only a validated public ID", async (t) => {
  let response = { ID: "12D3KooW" + "a".repeat(44), Addresses: ["/private/address"], PublicKey: "key" };
  const server = createServer((req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/v0/id");
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const kubo = createKuboClient(`http://127.0.0.1:${server.address().port}`);
  assert.equal(await kubo.peerId(), response.ID);
  response = { ID: "<script>" };
  await assert.rejects(kubo.peerId(), /Invalid Kubo peer identity/);
});

test("DAG statistics reject partial results and enforce size and block limits", async (t) => {
  let response = "";
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(response);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const kubo = createKuboClient(`http://127.0.0.1:${server.address().port}`);

  response = '{"TotalSize":5,"DagStats":[{"NumBlocks":1,"Size":5}]}\n';
  await assert.rejects(kubo.statCid("cid", 100, 100), /Incomplete Kubo DAG statistics/);
  response = '{"TotalSize":101,"DagStats":[{"NumBlocks":1,"Size":101}]}\n';
  await assert.rejects(kubo.statCid("cid", 100, 100), { status: 413 });
  response = '{"TotalSize":5,"DagStats":[{"NumBlocks":2,"Size":5}]}\n';
  await assert.rejects(kubo.statCid("cid", 100, 1), { status: 413 });
});

test("repository statistics validate byte counts and omit internal details", async (t) => {
  let response = { RepoSize: 123, StorageMax: 1000, RepoPath: "/private/path" };
  const server = createServer((req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/v0/repo/stat?size-only=true");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const kubo = createKuboClient(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(await kubo.repoStat(), { sizeBytes: 123, storageTargetBytes: 1000 });
  response = { RepoSize: -1, StorageMax: 1000 };
  await assert.rejects(kubo.repoStat(), /Invalid Kubo repository statistics/);
  response = { RepoSize: 123, StorageMax: "1000" };
  await assert.rejects(kubo.repoStat(), /Invalid Kubo repository statistics/);
});

test("node statistics expose validated aggregates without peer details", async (t) => {
  let peers = { Peers: [{ Peer: "peer-a", Addr: "private" }, { Peer: "peer-a" }, { Peer: "peer-b" }] };
  let bandwidth = { TotalIn: 100, TotalOut: 200, RateIn: 1.5, RateOut: 2 };
  const server = createServer((req, res) => {
    if (req.url === "/debug/metrics/prometheus") {
      assert.equal(req.method, "GET");
      return res.end("process_start_time_seconds 1.7e9\n");
    }
    assert.equal(req.method, "POST");
    if (req.url === "/api/v0/swarm/peers") return res.end(JSON.stringify(peers));
    if (req.url === "/api/v0/stats/bw") return res.end(JSON.stringify(bandwidth));
    if (req.url === "/api/v0/version") return res.end(JSON.stringify({ Version: "0.43.2", System: "private" }));
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const kubo = createKuboClient(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(await kubo.nodeStats(), {
    peerCount: 2,
    bandwidth: { totalInBytes: 100, totalOutBytes: 200, rateInBytesPerSecond: 1.5, rateOutBytesPerSecond: 2 },
    version: "0.43.2", startedAt: "2023-11-14T22:13:20.000Z",
  });
  peers = { Peers: null };
  assert.equal((await kubo.nodeStats()).peerCount, 0);
  bandwidth = { ...bandwidth, RateIn: -1 };
  await assert.rejects(kubo.nodeStats(), /Invalid Kubo node statistics/);
});

test("recursive pin listing requests canonical CIDs and accepts an empty repository", async (t) => {
  let data = {};
  const server = createServer((req, res) => {
    assert.equal(req.url, "/api/v0/pin/ls?type=recursive&cid-base=base32");
    res.end(JSON.stringify(data));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const kubo = createKuboClient(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(await kubo.recursivePinRoots(), []);
  data = { Keys: { bafyroot: { Type: "recursive" } } };
  assert.deepEqual(await kubo.recursivePinRoots(), ["bafyroot"]);
  data = { Keys: [] };
  await assert.rejects(kubo.recursivePinRoots(), /Invalid Kubo recursive pin list/);
});
