import crypto from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import pino from "pino";
import { mongoClientConfig, positiveInteger, required } from "./config.js";
import { createKuboClient } from "./kubo.js";
import { createPinService } from "./pins.js";
import { createApp } from "./app.js";

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
const port = positiveInteger("PORT", 3000);
const maxUploadBytes = positiveInteger("MAX_UPLOAD_BYTES", 100000000);
const maxPinBytes = positiveInteger("MAX_PIN_BYTES", 100000000);
const maxDagBlocks = positiveInteger("MAX_DAG_BLOCKS", 100000);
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
const pinService = createPinService({ users, pins, kubo, maxPinBytes, maxDagBlocks });
await pinService.initialize();
const app = await createApp({
  mongo, mongoDbName, apiTokens, pins, kubo, pinService, maxUploadBytes, logger, tokenHash,
  uploadDir: join(tmpdir(), "dgs-ipfs-uploads"),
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
