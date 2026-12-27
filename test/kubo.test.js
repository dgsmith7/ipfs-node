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
