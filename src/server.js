import crypto from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import pino from "pino";
import { adminOwnerUpdate, mongoClientConfig, positiveInteger, required } from "./config.js";
import { createKuboClient } from "./kubo.js";
import { createPinService } from "./pins.js";
import { createDiskGuard } from "./disk-guard.js";
import { createApp } from "./app.js";

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
const port = positiveInteger("PORT", 3000);
const maxUploadBytes = positiveInteger("MAX_UPLOAD_BYTES", 100000000);
const maxPinBytes = positiveInteger("MAX_PIN_BYTES", 100000000);
const maxDagBlocks = positiveInteger("MAX_DAG_BLOCKS", 100000);
const defaultCapacityBytes = positiveInteger("DEFAULT_CAPACITY_BYTES", 1000000000);
const adminCapacityBytes = process.env.ADMIN_CAPACITY_BYTES
  ? positiveInteger("ADMIN_CAPACITY_BYTES")
  : undefined;
const guestCapacityBytes = positiveInteger("GUEST_CAPACITY_BYTES", 2000000000);
const guestAccountCapacityBytes = positiveInteger("GUEST_ACCOUNT_CAPACITY_BYTES", 250000000);
const mongoDbName = process.env.MONGO_DB ?? "ipfs_pinning";
const kuboRpcUrl = required("KUBO_RPC_URL");
const kuboRpcToken = required("KUBO_RPC_TOKEN");
if (!/^[A-Za-z0-9_-]{43}$/.test(kuboRpcToken)) throw new Error("KUBO_RPC_TOKEN must be a 43-character base64url secret");
const initialToken = required("INITIAL_API_TOKEN");
if (kuboRpcToken === initialToken) throw new Error("KUBO_RPC_TOKEN must be separate from INITIAL_API_TOKEN");
const uploadDir = join(tmpdir(), "dgs-ipfs-uploads");
const diskGuard = createDiskGuard({
  volumePath: required("IPFS_VOLUME_MONITOR_PATH"),
  uploadPath: uploadDir,
  guestStopPercent: positiveInteger("DISK_GUEST_STOP_PERCENT", 85),
  adminStopPercent: positiveInteger("DISK_ADMIN_STOP_PERCENT", 90),
  logger,
});

const { uri: mongoUri, options: mongoOptions } = mongoClientConfig();
const mongo = new MongoClient(mongoUri, mongoOptions);
await mongo.connect();
const db = mongo.db(mongoDbName);
const users = db.collection("users");
const apiTokens = db.collection("api_tokens");
const pins = db.collection("pins");

await users.createIndex({ ownerId: 1 }, { unique: true });
await apiTokens.createIndex({ tokenHash: 1 }, { unique: true });
await apiTokens.createIndex({ ownerId: 1, _id: -1 });
await pins.createIndex({ requestId: 1 }, { unique: true });
await pins.createIndex({ cid: 1, ownerId: 1 });
await pins.createIndex({ ownerId: 1, status: 1 });
await pins.createIndex({ ownerId: 1, createdAt: -1, _id: -1 });

const initialOwner = await users.findOneAndUpdate(
  { ownerId: "admin" },
  adminOwnerUpdate(defaultCapacityBytes, adminCapacityBytes),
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

const kubo = createKuboClient(kuboRpcUrl, kuboRpcToken);
const pinService = createPinService({
  users, pins, kubo, maxPinBytes, maxDagBlocks, guestCapacityBytes, guestAccountCapacityBytes, diskGuard,
});
await pinService.initialize();
const app = await createApp({
  mongo, mongoDbName, apiTokens, pins, kubo, pinService, maxUploadBytes, logger, tokenHash,
  uploadDir,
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
