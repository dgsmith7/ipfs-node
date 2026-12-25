export class KuboError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = "KuboError";
    this.status = status;
  }
}

export function createKuboClient(baseUrl) {
  async function rpc(command, options = {}) {
    const url = new URL(`/api/v0/${command}`, baseUrl);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.append(key, String(value));
    }
    const response = await fetch(url, {
      method: "POST",
      headers: options.headers,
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

  return {
    async add(file) {
      const form = new FormData();
      form.append("file", new Blob([file.buffer], { type: file.mimetype || "application/octet-stream" }), file.originalname);
      const result = await rpc("add", { body: form, timeout: 300000 });
      if (!result.Hash) throw new KuboError("Kubo did not return an uploaded CID");
      return { cid: result.Hash, size: Number(result.Size ?? 0) };
    },

    async statCid(cid) {
      const data = await rpc("block/stat", {
        query: { arg: cid },
        timeout: 30000,
      });
      if (!data.Key) throw new KuboError("CID could not be resolved");
      return { cid: data.Key, size: Number(data.CumulativeSize ?? data.Size ?? 0) };
    },

    async pinAdd(cid, name) {
      const result = await rpc("pin/add", {
        query: { arg: cid, name },
        timeout: 300000,
      });
      return result.Pins ?? [];
    },

    async pinRemove(cid) {
      return rpc("pin/rm", {
        query: { arg: cid },
        timeout: 300000,
      });
    },

    async pinList() {
      return rpc("pin/ls", {
        query: { type: "all", quiet: "false", names: "true" },
        timeout: 30000,
      });
    },
  };
}
