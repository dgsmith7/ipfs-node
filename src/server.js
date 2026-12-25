import crypto from "node:crypto";
import express from "express";
import helmet from "helmet";
import multer from "multer";
import { MongoClient } from "mongodb";
import pino from "pino";
import { mongoClientConfig, positiveInteger, required } from "./config.js";
import { createKuboClient, KuboError } from "./kubo.js";

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
const port = positiveInteger("PORT", 3000);
const maxUploadBytes = positiveInteger("MAX_UPLOAD_BYTES", 100000000);
const defaultCapacityBytes = positiveInteger("DEFAULT_CAPACITY_BYTES", 1000000000);
const mongoDbName = process.env.MONGO_DB ?? "ipfs_pinning";
const kuboRpcUrl = required("KUBO_RPC_URL");
const initialToken = required("INITIAL_API_TOKEN");

const { uri: mongoUri, options: mongoOptions } = mongoClientConfig();
const mongo = new MongoClient(mongoUri, mongoOptions);
await mongo.connect();
const db = mongo.db(mongoDbName);
const users = db.collection("users");
const apiTokens = db.collection("api_tokens");
const pins = db.collection("pins");

await users.createIndex({ ownerId: 1 }, { unique: true });
await apiTokens.createIndex({ tokenHash: 1 }, { unique: true });
await pins.createIndex({ requestId: 1 }, { unique: true });
await pins.createIndex({ cid: 1, ownerId: 1 });
await pins.createIndex({ ownerId: 1, status: 1 });

const initialOwner = await users.findOneAndUpdate(
  { ownerId: "admin" },
  {
    $setOnInsert: {
      ownerId: "admin",
      name: "Administrator",
      status: "active",
      capacityBytes: defaultCapacityBytes,
      volumeBytes: 0,
      createdAt: new Date(),
    },
  },
  { upsert: true, returnDocument: "after" }
);

const tokenHash = (token) => crypto.createHash("sha256").update(token).digest("hex");
await apiTokens.updateOne(
  { name: "initial-admin-token" },
  {
    $setOnInsert: {
      name: "initial-admin-token",
      tokenHash: tokenHash(initialToken),
      ownerId: initialOwner.ownerId,
      scopes: ["pins:read", "pins:write", "admin"],
      revoked: false,
      createdAt: new Date(),
    },
  },
  { upsert: true }
);

const kubo = createKuboClient(kuboRpcUrl);
const app = express();

app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "1mb" }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxUploadBytes, files: 1 },
});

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

async function reconcileVolume(ownerId) {
  const ownerPins = await pins.find({ ownerId, status: "pinned" }).toArray();
  const volumeBytes = ownerPins.reduce((sum, pin) => sum + Number(pin.sizeBytes ?? 0), 0);
  await users.updateOne({ ownerId }, { $set: { volumeBytes, updatedAt: new Date() } });
  return volumeBytes;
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

app.post("/pins", requireWrite, (req, res, next) => {
  const contentType = req.get("content-type") ?? "";
  if (contentType.startsWith("multipart/form-data")) {
    return upload.single("file")(req, res, (error) => error ? next(error) : createFilePin(req, res));
  }
  return createCidPin(req, res);
});

async function createFilePin(req, res) {
  if (!req.file) return res.status(400).json({ error: "A file field is required" });
  const owner = await users.findOne({ ownerId: req.ownerId });
  if (!owner || owner.status !== "active") return res.status(403).json({ error: "Account is not active" });

  const existingVolume = await reconcileVolume(req.ownerId);
  if (existingVolume + req.file.size > owner.capacityBytes) {
    return res.status(413).json({ error: "Account storage capacity exceeded" });
  }

  try {
    const uploaded = await kubo.add(req.file);
    if (existingVolume + uploaded.size > owner.capacityBytes) {
      await kubo.pinRemove(uploaded.cid).catch(() => {});
      return res.status(413).json({ error: "Account storage capacity exceeded" });
    }
    const pinResult = await createPinRecord(req.ownerId, uploaded.cid, req.body.name || req.file.originalname, uploaded.size);
    res.status(202).json(pinResult);
  } catch (error) {
    throw error;
  }
}

async function createCidPin(req, res) {
  const { cid, name } = req.body ?? {};
  if (!cidLooksValid(cid)) return res.status(400).json({ error: "A valid CID is required" });

  const owner = await users.findOne({ ownerId: req.ownerId });
  if (!owner || owner.status !== "active") return res.status(403).json({ error: "Account is not active" });
  const stat = await kubo.statCid(cid);
  const existingVolume = await reconcileVolume(req.ownerId);
  if (existingVolume + stat.size > owner.capacityBytes) {
    return res.status(413).json({ error: "Account storage capacity exceeded" });
  }
  const pinResult = await createPinRecord(req.ownerId, cid, name || cid, stat.size);
  res.status(202).json(pinResult);
}

async function createPinRecord(ownerId, cid, name, sizeBytes) {
  const existing = await pins.findOne({ ownerId, cid, status: "pinned" });
  if (existing) return publicPin(existing);

  const requestId = crypto.randomUUID();
  const record = {
    requestId,
    cid,
    name: String(name).slice(0, 255),
    ownerId,
    status: "pinned",
    sizeBytes: Number(sizeBytes),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await kubo.pinAdd(cid, record.name);
  await pins.insertOne(record);
  await reconcileVolume(ownerId);
  return publicPin(record);
}

function publicPin(record) {
  return {
    requestid: record.requestId,
    status: record.status,
    cid: record.cid,
    name: record.name,
    created: record.createdAt,
  };
}

app.get("/pins", requireWrite, async (req, res) => {
  const records = await pins.find({ ownerId: req.ownerId }).sort({ createdAt: -1 }).limit(100).toArray();
  res.json({ count: records.length, results: records.map(publicPin) });
});

app.get("/pins/:requestId", requireWrite, async (req, res) => {
  const record = await pins.findOne({ requestId: req.params.requestId, ownerId: req.ownerId });
  if (!record) return res.status(404).json({ error: "Pin request not found" });
  res.json(publicPin(record));
});

app.delete("/pins/:requestId", requireWrite, async (req, res) => {
  const record = await pins.findOne({ requestId: req.params.requestId, ownerId: req.ownerId });
  if (!record) return res.status(404).json({ error: "Pin request not found" });

  await pins.deleteOne({ _id: record._id });
  const remaining = await pins.countDocuments({ cid: record.cid, status: "pinned" });
  if (remaining === 0) await kubo.pinRemove(record.cid);
  await reconcileVolume(req.ownerId);
  res.status(202).json({ requestid: record.requestId, status: "unpinned" });
});

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: error.message });
  }
  if (error instanceof KuboError) {
    logger.error({ err: error }, "Kubo request failed");
    return res.status(error.status).json({ error: error.message });
  }
  logger.error({ err: error }, "Unhandled application error");
  res.status(500).json({ error: "Internal server error" });
});

const server = app.listen(port, "0.0.0.0", () => {
  logger.info({ port }, "Pinning service listening");
});

async function shutdown(signal) {
  logger.info({ signal }, "Shutting down");
  server.close(async () => {
    await mongo.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
