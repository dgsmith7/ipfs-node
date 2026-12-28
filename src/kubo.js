import { openAsBlob } from "node:fs";

export class KuboError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = "KuboError";
    this.status = status;
  }
}

export function createKuboClient(baseUrl, token) {
  const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
  async function rpc(command, options = {}) {
    const url = new URL(`/api/v0/${command}`, baseUrl);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.append(key, String(value));
    }
    const response = await fetch(url, {
      method: "POST",
      headers: { ...authHeaders, ...options.headers },
      body: options.body,
      signal: AbortSignal.timeout(options.timeout ?? 30000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new KuboError(text || `Kubo RPC ${command} failed`, 502);
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      const lines = text.trim().split("\n").filter(Boolean);
      if (lines.length === 0) return {};
      try {
        return JSON.parse(lines.at(-1));
      } catch {
        throw new KuboError(`Unexpected Kubo RPC response for ${command}`, 502);
      }
    }
  }

  async function hasPinOfType(cid, type) {
    const url = new URL("/api/v0/pin/ls", baseUrl);
    url.searchParams.set("arg", cid);
    url.searchParams.set("type", type);
    const response = await fetch(url, { method: "POST", headers: authHeaders, signal: AbortSignal.timeout(30000) });
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new KuboError("Invalid Kubo pin status response");
    }
    if (!response.ok) {
      if (data.Message === `path '${cid}' is not pinned`) return false;
      throw new KuboError(`Kubo pin status failed: ${data.Message || response.status}`);
    }
    if (!data.Keys || typeof data.Keys !== "object" || Object.keys(data.Keys).length !== 1) {
      throw new KuboError("Invalid Kubo pin status response");
    }
    return true;
  }

  return {
    async peerId() {
      const data = await rpc("id", { timeout: 5000 });
      if (typeof data.ID !== "string" || !/^[a-zA-Z0-9]{32,128}$/.test(data.ID)) {
        throw new KuboError("Invalid Kubo peer identity");
      }
      return data.ID;
    },

    async add(file) {
      const form = new FormData();
      const blob = await openAsBlob(file.path, { type: file.mimetype || "application/octet-stream" });
      form.append("file", blob, file.originalname);
      const result = await rpc("add", { query: { pin: false }, body: form, timeout: 300000 });
      if (!result.Hash) throw new KuboError("Kubo did not return an uploaded CID");
      return { cid: result.Hash };
    },

    async addDirectory(files) {
      const form = new FormData();
      const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.originalname), Buffer.from(b.originalname)));
      for (const file of sorted) {
        const blob = await openAsBlob(file.path, { type: "application/octet-stream" });
        form.append("file", blob, encodeURIComponent(file.originalname));
      }
      const result = await rpc("add", {
        query: { pin: false, "wrap-with-directory": true },
        body: form,
        timeout: 300000,
      });
      if (result.Name !== "" || typeof result.Hash !== "string" || !result.Hash) {
        throw new KuboError("Kubo did not return the directory root");
      }
      return { cid: result.Hash };
    },

    async canonicalCid(cid) {
      const data = await rpc("cid/base32", { query: { arg: cid } });
      if (data.ErrorMsg || !data.Formatted) throw new KuboError("CID could not be normalized", 400);
      return data.Formatted;
    },

    async statCid(cid, maxBytes, maxBlocks) {
      const url = new URL("/api/v0/dag/stat", baseUrl);
      url.searchParams.set("arg", cid);
      url.searchParams.set("progress", "true");
      const abort = new AbortController();
      const response = await fetch(url, {
        method: "POST",
        headers: authHeaders,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(300000)]),
      });
      if (!response.ok || !response.body) {
        throw new KuboError(`Kubo DAG statistics failed: ${await response.text()}`);
      }

      let buffer = "";
      let final;
      let emptyProgress = false;
      try {
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          buffer += chunk;
          if (buffer.length > 1024 * 1024) throw new KuboError("Kubo DAG statistics response exceeded its limit");
          let newline;
          while ((newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (!line.trim()) continue;
            let data;
            try {
              data = JSON.parse(line);
            } catch {
              throw new KuboError("Invalid Kubo DAG statistics response");
            }
            if (!data || !Array.isArray(data.DagStats) || data.DagStats.length !== 1 ||
                !Number.isSafeInteger(data.DagStats[0].NumBlocks) || data.DagStats[0].NumBlocks < 1) {
              throw new KuboError("Invalid Kubo DAG statistics response");
            }
            if (maxBlocks !== undefined && data.DagStats[0].NumBlocks > maxBlocks) {
              throw new KuboError("Pin exceeds the allowed block count", 413);
            }
            if (data.TotalSize === undefined && data.DagStats?.length === 1 &&
                data.DagStats[0].NumBlocks === 1 && (data.DagStats[0].Size ?? 0) === 0) {
              emptyProgress = true;
              continue;
            }
            if (!Number.isSafeInteger(data.TotalSize) || data.TotalSize < 0) {
              throw new KuboError("Invalid Kubo DAG size");
            }
            if (maxBytes !== undefined && data.TotalSize > maxBytes) {
              throw new KuboError("Pin exceeds the allowed size", 413);
            }
            if (Number.isSafeInteger(data.UniqueBlocks) && data.UniqueBlocks > 0) final = data;
          }
        }
        if (buffer.trim()) throw new KuboError("Incomplete Kubo DAG statistics response");
        if (!final && emptyProgress) {
          const format = await rpc("cid/format", { query: { arg: cid, f: "%c" } });
          const block = await rpc("block/stat", { query: { arg: cid } });
          if (format.Formatted === "raw" && block.Key && block.Size === 0) return { cid, size: 0 };
        }
        if (!final) throw new KuboError("Incomplete Kubo DAG statistics response");
        return { cid, size: final.TotalSize };
      } finally {
        abort.abort();
      }
    },

    async isPinned(cid) {
      return hasPinOfType(cid, "recursive");
    },

    async isDirectlyPinned(cid) {
      return hasPinOfType(cid, "direct");
    },

    async pinAdd(cid) {
      const result = await rpc("pin/add", {
        query: { arg: cid },
        timeout: 300000,
      });
      if (!Array.isArray(result.Pins) || result.Pins.length === 0) {
        throw new KuboError("Kubo did not confirm the pin");
      }
      return result.Pins;
    },

    async pinRemove(cid) {
      const result = await rpc("pin/rm", {
        query: { arg: cid },
        timeout: 300000,
      });
      if (!Array.isArray(result.Pins) || result.Pins.length === 0) {
        throw new KuboError("Kubo did not confirm pin removal");
      }
      return result;
    },

    async pinList() {
      return rpc("pin/ls", {
        query: { type: "all", quiet: "false", names: "true" },
        timeout: 30000,
      });
    },

    async recursivePinRoots() {
      const data = await rpc("pin/ls", {
        query: { type: "recursive", "cid-base": "base32" },
      });
      if (Object.keys(data).length === 0) return [];
      if (!data.Keys || typeof data.Keys !== "object" || Array.isArray(data.Keys)) {
        throw new KuboError("Invalid Kubo recursive pin list");
      }
      return Object.keys(data.Keys);
    },

    async nodeStats() {
      const metricsUrl = new URL("/debug/metrics/prometheus", baseUrl);
      const [peers, bandwidth, version, metricsResponse] = await Promise.all([
        rpc("swarm/peers", { timeout: 5000 }),
        rpc("stats/bw", { timeout: 5000 }),
        rpc("version", { timeout: 5000 }),
        fetch(metricsUrl, { headers: authHeaders, signal: AbortSignal.timeout(5000) }),
      ]);
      if (!metricsResponse.ok) throw new KuboError("Kubo process metrics unavailable");
      const metrics = await metricsResponse.text();
      const start = /^process_start_time_seconds ([0-9.eE+-]+)$/m.exec(metrics);
      const startedAtSeconds = start ? Number(start[1]) : NaN;
      if ((peers.Peers !== null && !Array.isArray(peers.Peers)) ||
          (peers.Peers ?? []).some((peer) => typeof peer.Peer !== "string" || !peer.Peer) ||
          ![bandwidth.TotalIn, bandwidth.TotalOut].every((value) => Number.isSafeInteger(value) && value >= 0) ||
          ![bandwidth.RateIn, bandwidth.RateOut].every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0) ||
          typeof version.Version !== "string" || !/^[0-9A-Za-z.+-]{1,80}$/.test(version.Version) ||
          !Number.isFinite(startedAtSeconds) || startedAtSeconds <= 0 || startedAtSeconds > Date.now() / 1000 + 60) {
        throw new KuboError("Invalid Kubo node statistics");
      }
      return {
        peerCount: new Set((peers.Peers ?? []).map((peer) => peer.Peer)).size,
        bandwidth: {
          totalInBytes: bandwidth.TotalIn, totalOutBytes: bandwidth.TotalOut,
          rateInBytesPerSecond: bandwidth.RateIn, rateOutBytesPerSecond: bandwidth.RateOut,
        },
        version: version.Version,
        startedAt: new Date(startedAtSeconds * 1000).toISOString(),
      };
    },

    async repoStat() {
      const data = await rpc("repo/stat", { query: { "size-only": "true" } });
      if (!Number.isSafeInteger(data.RepoSize) || data.RepoSize < 0 ||
          !Number.isSafeInteger(data.StorageMax) || data.StorageMax < 0) {
        throw new KuboError("Invalid Kubo repository statistics");
      }
      return { sizeBytes: data.RepoSize, storageTargetBytes: data.StorageMax };
    },
  };
}
