import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createKuboClient } from "../src/kubo.js";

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
