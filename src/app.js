import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import helmet from "helmet";
import multer from "multer";
import { KuboError } from "./kubo.js";
import { PinError } from "./pins.js";
import { createMutationQueue } from "./mutation-queue.js";

export async function createApp({ mongo, mongoDbName, apiTokens, pins, kubo, pinService, maxUploadBytes, logger, tokenHash, uploadDir }) {
  await mkdir(uploadDir, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(uploadDir, { withFileTypes: true })) {
    if (entry.isFile() && /^[a-f0-9]{32}$/.test(entry.name)) await unlink(join(uploadDir, entry.name));
  }

  const app = express();
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(express.json({ limit: "1mb" }));

  const upload = multer({ dest: uploadDir, limits: { fileSize: maxUploadBytes, files: 1 } });
  const mutationQueue = createMutationQueue();

  function cidLooksValid(cid) {
    return typeof cid === "string" && /^[a-zA-Z0-9]+$/.test(cid) && cid.length >= 46 && cid.length <= 128;
  }

  async function authenticate(req, res, next) {
    const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(req.get("authorization") ?? "");
    if (!match) return res.status(401).json({ error: "Bearer API token required" });
    try {
      const token = await apiTokens.findOne({
        tokenHash: tokenHash(match[1]),
        revoked: { $ne: true },
      });
      if (!token) return res.status(401).json({ error: "Invalid API token" });
      req.ownerId = token.ownerId;
      req.scopes = token.scopes ?? [];
      await apiTokens.updateOne({ _id: token._id }, { $set: { lastUsedAt: new Date() } });
      next();
    } catch (error) {
      next(error);
    }
  }

  function requireWrite(req, res, next) {
    if (!req.scopes.includes("pins:write") && !req.scopes.includes("admin")) {
      return res.status(403).json({ error: "Token lacks pin write access" });
    }
    next();
  }

  app.get("/health/live", (_req, res) => res.status(200).json({ status: "ok" }));
  app.get("/health/ready", async (_req, res) => {
    try {
      await mongo.db(mongoDbName).admin().ping();
      await kubo.pinList();
      res.status(200).json({ status: "ready" });
    } catch (error) {
      res.status(503).json({ status: "not-ready" });
    }
  });

  app.use("/pins", authenticate);

  app.post("/pins", requireWrite, async (req, res) => {
    const release = await mutationQueue.acquire();
    try {
      if (res.destroyed) return;
      const contentType = req.get("content-type") ?? "";
      if (contentType.startsWith("multipart/form-data")) {
        await pinService.requireActiveOwner(req.ownerId);
        await new Promise((resolve, reject) => {
          upload.single("file")(req, res, (error) => error ? reject(error) : resolve());
        });
        if (!req.file) throw new PinError("A file field is required", 400);
        let result;
        try {
          const uploaded = await kubo.add(req.file);
          result = await pinService.create(req.ownerId, uploaded.cid, req.body.name || req.file.originalname);
        } finally {
          await unlink(req.file.path);
        }
        return res.status(202).json(result);
      }

      const { cid, name } = req.body ?? {};
      if (!cidLooksValid(cid)) throw new PinError("A valid CID is required", 400);
      const result = await pinService.create(req.ownerId, cid, name);
      return res.status(202).json(result);
    } finally {
      release();
    }
  });

  app.get("/pins", requireWrite, async (req, res) => {
    const records = await pins.find({ ownerId: req.ownerId }).sort({ createdAt: -1 }).limit(100).toArray();
    res.json({ count: records.length, results: records.map(pinService.publicPin) });
  });

  app.get("/pins/:requestId", requireWrite, async (req, res) => {
    const record = await pins.findOne({ requestId: req.params.requestId, ownerId: req.ownerId });
    if (!record) return res.status(404).json({ error: "Pin request not found" });
    res.json(pinService.publicPin(record));
  });

  app.delete("/pins/:requestId", requireWrite, async (req, res) => {
    const release = await mutationQueue.acquire();
    try {
      if (res.destroyed) return;
      const result = await pinService.remove(req.ownerId, req.params.requestId);
      res.status(202).json(result);
    } finally {
      release();
    }
  });

  app.use((error, _req, res, _next) => {
    if (error instanceof multer.MulterError) {
      return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: error.message });
    }
    if (error instanceof PinError) {
      if (error.status === 503) res.set("Retry-After", "5");
      return res.status(error.status).json({ error: error.message });
    }
    if (error instanceof KuboError) {
      logger.error({ err: error }, "Kubo request failed");
      return res.status(error.status).json({ error: error.message });
    }
    logger.error({ err: error }, "Unhandled application error");
    res.status(500).json({ error: "Internal server error" });
  });
  return app;
}
