import crypto from "node:crypto";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import helmet from "helmet";
import { ObjectId } from "mongodb";
import multer from "multer";
import { KuboError } from "./kubo.js";
import { isGuestOwnerId, PinError } from "./pins.js";
import { createMutationQueue } from "./mutation-queue.js";
import { directoryUpload } from "./directory-upload.js";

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
  const uploadDirectory = directoryUpload(uploadDir, maxUploadBytes);
  const mutationQueue = createMutationQueue();

  function cidLooksValid(cid) {
    return typeof cid === "string" && /^[a-zA-Z0-9]+$/.test(cid) && cid.length >= 46 && cid.length <= 128;
  }

  async function authenticate(req, res, next) {
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(req.get("authorization") ?? "");
    if (!match) return res.status(401).json({ error: "Bearer API token required" });
    try {
      const token = await apiTokens.findOne({
        tokenHash: tokenHash(match[1]),
        revoked: { $ne: true },
      });
      if (!token) return res.status(401).json({ error: "Invalid API token" });
      req.ownerId = token.ownerId;
      req.scopes = token.scopes ?? [];
      await pinService.requireActiveOwner(token.ownerId);
      const guestOwner = req.get("X-Guest-Owner");
      if (guestOwner !== undefined) {
        if (token.ownerId !== "admin" || !Array.isArray(token.scopes) ||
            token.scopes.length !== 1 || token.scopes[0] !== "guests:portal") {
          return res.status(403).json({ error: "Guest portal access required" });
        }
        if (!isGuestOwnerId(guestOwner)) return res.status(400).json({ error: "Invalid guest owner ID" });
        const owner = await pinService.requireActiveOwner(guestOwner);
        if (owner.kind !== "guest") return res.status(403).json({ error: "Guest portal access required" });
        req.ownerId = guestOwner;
        req.scopes = ["pins:read", "pins:write", "tokens:manage"];
      }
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

  function requireRead(req, res, next) {
    if (!req.scopes.includes("pins:read") && !req.scopes.includes("pins:write") && !req.scopes.includes("admin")) {
      return res.status(403).json({ error: "Token lacks pin read access" });
    }
    next();
  }

  function requireTokenManagement(req, res, next) {
    if (!req.scopes.includes("tokens:manage") && !req.scopes.includes("admin")) {
      return res.status(403).json({ error: "Token lacks token management access" });
    }
    next();
  }

  function requireAdmin(req, res, next) {
    if (!req.scopes.includes("admin")) {
      return res.status(403).json({ error: "Admin access required" });
    }
    next();
  }

  function publicToken(token) {
    return {
      id: token._id.toString(),
      name: token.name,
      scopes: token.scopes,
      created: token.createdAt,
      lastUsed: token.lastUsedAt ?? null,
      revoked: token.revoked === true,
    };
  }

  app.get("/health/live", (_req, res) => res.status(200).json({ status: "ok" }));
  app.get("/health/node-info", async (_req, res) => {
    try {
      res.set("Cache-Control", "no-store").json({ peerId: await kubo.peerId() });
    } catch (error) {
      logger.warn({ err: error }, "Could not retrieve node identity");
      res.set("Cache-Control", "no-store").status(503).json({ error: "Node identity unavailable" });
    }
  });
  app.get("/health/ready", async (_req, res) => {
    try {
      await mongo.db(mongoDbName).admin().ping();
      await kubo.pinList();
      res.status(200).json({ status: "ready" });
    } catch (error) {
      res.status(503).json({ status: "not-ready" });
    }
  });

  app.get("/account", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, authenticate, requireRead, async (req, res) => res.json(await pinService.accountSummary(req.ownerId)));

  app.use("/pins", authenticate);

  app.post("/pins/directory", requireWrite, async (req, res) => {
    const release = await mutationQueue.acquire();
    try {
      if (res.destroyed) return;
      if (!req.is("multipart/form-data")) throw new PinError("A multipart directory upload is required", 415);
      await pinService.requireActiveOwner(req.ownerId);
      await pinService.requirePinCapacity(req.ownerId);
      await uploadDirectory(req, res);
      let result;
      let failure;
      let failed = false;
      try {
        if (!req.files?.length) throw new PinError("At least one file is required", 400);
        if (Object.keys(req.body).some((key) => key !== "name") ||
            (req.body.name !== undefined && (typeof req.body.name !== "string" ||
              !req.body.name.trim() || req.body.name.length > 255))) {
          throw new PinError("Invalid directory name", 400);
        }
        if (res.destroyed) return;
        const uploaded = await kubo.addDirectory(req.files);
        result = await pinService.create(req.ownerId, uploaded.cid, req.body.name || "Directory");
      } catch (error) {
        failed = true;
        failure = error;
      } finally {
        const cleanup = await Promise.allSettled(req.files.map((file) => unlink(file.path)));
        const failures = cleanup.filter((result) => result.status === "rejected").map((result) => result.reason);
        if (failures.length) {
          throw new AggregateError(failed ? [failure, ...failures] : failures, "Directory upload cleanup failed");
        }
      }
      if (failed) throw failure;
      return res.status(202).json(result);
    } finally {
      release();
    }
  });

  app.post("/pins", requireWrite, async (req, res) => {
    const release = await mutationQueue.acquire();
    try {
      if (res.destroyed) return;
      const contentType = req.get("content-type") ?? "";
      if (contentType.startsWith("multipart/form-data")) {
        await pinService.requireActiveOwner(req.ownerId);
        await pinService.requirePinCapacity(req.ownerId);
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

  app.get("/pins", requireRead, async (req, res) => {
    const filter = { ownerId: req.ownerId };
    const { before } = req.query;
    if (before !== undefined) {
      const match = typeof before === "string" &&
        /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([a-f\d]{24})$/.exec(before);
      if (!match) return res.status(400).json({ error: "Invalid pin cursor" });
      const createdAt = new Date(match[1]);
      if (!Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== match[1]) {
        return res.status(400).json({ error: "Invalid pin cursor" });
      }
      filter.$or = [
        { createdAt: { $lt: createdAt } },
        { createdAt, _id: { $lt: new ObjectId(match[2]) } },
      ];
    }
    const records = await pins.find(filter).sort({ createdAt: -1, _id: -1 }).limit(101).toArray();
    const page = records.slice(0, 100);
    const last = page.at(-1);
    res.json({
      count: page.length,
      results: page.map(pinService.publicPin),
      next: records.length > 100 ? `${last.createdAt.toISOString()}_${last._id.toHexString()}` : null,
    });
  });

  app.get("/pins/:requestId", requireRead, async (req, res) => {
    const record = await pins.findOne({ requestId: req.params.requestId, ownerId: req.ownerId });
    if (!record) return res.status(404).json({ error: "Pin request not found" });
    res.json(pinService.publicPin(record));
  });

  app.delete("/pins/:requestId", requireWrite, async (req, res) => {
    const release = await mutationQueue.acquire();
    try {
      if (res.destroyed) return;
      await pinService.requireActiveOwner(req.ownerId);
      const result = await pinService.remove(req.ownerId, req.params.requestId);
      res.status(202).json(result);
    } finally {
      release();
    }
  });

  app.use("/tokens", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, authenticate, requireTokenManagement);

  app.get("/tokens", async (req, res) => {
    const { before } = req.query;
    if (before !== undefined && (typeof before !== "string" || !/^[a-f\d]{24}$/i.test(before))) {
      return res.status(400).json({ error: "Invalid token cursor" });
    }
    const filter = { ownerId: req.ownerId };
    if (before !== undefined) filter._id = { $lt: new ObjectId(before) };
    const records = await apiTokens.find(filter).sort({ _id: -1 }).limit(101).toArray();
    const page = records.slice(0, 100);
    res.json({
      count: page.length,
      results: page.map(publicToken),
      next: records.length > 100 ? page.at(-1)._id.toString() : null,
    });
  });

  app.post("/tokens", async (req, res) => {
    await pinService.requireActiveOwner(req.ownerId);
    const { name, scopes } = req.body ?? {};
    const allowedScopes = ["pins:read", "pins:write", "tokens:manage", "admin:storage:read", "guests:provision", "guests:portal", "guests:manage"];
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
      return res.status(400).json({ error: "Token name must be between 1 and 100 characters" });
    }
    if (name.trim() === "initial-admin-token") return res.status(400).json({ error: "Token name is reserved" });
    if (!Array.isArray(scopes) || scopes.length === 0 ||
        scopes.some((scope) => typeof scope !== "string" || !allowedScopes.includes(scope)) ||
        new Set(scopes).size !== scopes.length) {
      return res.status(400).json({ error: "Invalid token scopes" });
    }
    if (!req.scopes.includes("admin") && scopes.some((scope) => !req.scopes.includes(scope))) {
      return res.status(403).json({ error: "Cannot grant scopes not held by this token" });
    }
    if (!req.scopes.includes("admin") && scopes.includes("admin:storage:read")) {
      return res.status(403).json({ error: "Only an administrator can grant storage monitoring access" });
    }
    if (scopes.includes("guests:provision") && (req.ownerId !== "admin" || !req.scopes.includes("admin"))) {
      return res.status(403).json({ error: "Only the administrator can grant guest provisioning access" });
    }
    if (scopes.includes("guests:portal") &&
        (req.ownerId !== "admin" || !req.scopes.includes("admin") || scopes.length !== 1)) {
      return res.status(403).json({ error: "Guest portal access requires a dedicated administrator-issued token" });
    }
    if (scopes.includes("guests:manage") &&
        (req.ownerId !== "admin" || !req.scopes.includes("admin") || scopes.length !== 1)) {
      return res.status(403).json({ error: "Guest management requires a dedicated administrator-issued token" });
    }
    const rawToken = crypto.randomBytes(32).toString("base64url");
    const record = {
      name: name.trim(),
      ownerId: req.ownerId,
      scopes,
      tokenHash: tokenHash(rawToken),
      revoked: false,
      createdAt: new Date(),
    };
    const result = await apiTokens.insertOne(record);
    res.status(201).json({ ...publicToken({ ...record, _id: result.insertedId }), token: rawToken });
  });

  app.delete("/tokens/:id", async (req, res) => {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ error: "Token not found" });
    }
    const filter = { _id: new ObjectId(req.params.id), ownerId: req.ownerId, revoked: { $ne: true } };
    if (!req.scopes.includes("admin")) filter.scopes = { $ne: "admin" };
    const result = await apiTokens.updateOne(filter, { $set: { revoked: true, revokedAt: new Date() } });
    if (result.matchedCount !== 1) return res.status(404).json({ error: "Token not found" });
    res.status(204).end();
  });

  const requireMonitoring = [(_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, authenticate, async (req, res, next) => {
    if (!req.scopes.includes("admin") && !req.scopes.includes("admin:storage:read")) {
      return res.status(403).json({ error: "Storage monitoring access required" });
    }
    await pinService.requireActiveOwner(req.ownerId);
    next();
  }];

  app.get("/admin/storage", requireMonitoring, async (_req, res) => {
    const [quotas, repository, disks] = await Promise.all([
      pinService.storageSummary(), kubo.repoStat(), pinService.diskSummary(),
    ]);
    res.json({ quotas, repository, disks });
  });

  app.get("/admin/node", requireMonitoring, async (_req, res) => {
    const [node, pins] = await Promise.all([kubo.nodeStats(), pinService.healthSummary()]);
    res.json({ node, pins });
  });

  app.put("/admin/guests/:ownerId", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, authenticate, async (req, res) => {
    if (req.ownerId !== "admin" || (!req.scopes.includes("admin") && !req.scopes.includes("guests:provision"))) {
      return res.status(403).json({ error: "Guest provisioning access required" });
    }
    await pinService.requireActiveOwner(req.ownerId);
    if (req.body !== undefined &&
        (!req.body || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length !== 0)) {
      return res.status(400).json({ error: "Guest provisioning does not accept request fields" });
    }
    return res.json(await pinService.provisionGuest(req.params.ownerId));
  });

  app.use("/admin/guest-management", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, authenticate, (req, res, next) => {
    if (req.ownerId !== "admin" || (!req.scopes.includes("admin") &&
        !(req.scopes.length === 1 && req.scopes[0] === "guests:manage"))) {
      return res.status(403).json({ error: "Guest management access required" });
    }
    next();
  });
  app.get("/admin/guest-management/:ownerId", async (req, res) =>
    res.json(await pinService.guestSummary(req.params.ownerId)));
  app.put("/admin/guest-management/:ownerId/access", async (req, res) => {
    const value = req.body;
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 2 || !Object.hasOwn(value, "status") || !Object.hasOwn(value, "revision")) {
      return res.status(400).json({ error: "Invalid guest access update" });
    }
    const release = await mutationQueue.acquire();
    try {
      if (res.destroyed) return;
      return res.json(await pinService.setGuestAccess(req.params.ownerId, value.status, value.revision));
    } finally { release(); }
  });
  app.put("/admin/guest-management/:ownerId/quota", async (req, res) => {
    const value = req.body;
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 2 || !Object.hasOwn(value, "expectedBytes") || !Object.hasOwn(value, "capacityBytes")) {
      return res.status(400).json({ error: "Invalid guest quota update" });
    }
    const release = await mutationQueue.acquire();
    try {
      if (res.destroyed) return;
      return res.json(await pinService.setGuestCapacity(req.params.ownerId, value.expectedBytes, value.capacityBytes));
    } finally { release(); }
  });

  app.use("/admin", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, authenticate, requireAdmin);

  app.use((error, req, res, _next) => {
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === "LIMIT_FILE_SIZE" ||
        (req.path === "/pins/directory" && ["LIMIT_FILE_COUNT", "LIMIT_PART_COUNT"].includes(error.code));
      return res.status(tooLarge ? 413 : 400).json({ error: error.message });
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
