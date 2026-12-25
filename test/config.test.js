import test from "node:test";
import assert from "node:assert/strict";
import { mongoClientConfig, positiveInteger } from "../src/config.js";

test("positiveInteger accepts a safe positive environment value", () => {
  process.env.TEST_POSITIVE_INTEGER = "42";
  assert.equal(positiveInteger("TEST_POSITIVE_INTEGER", 10), 42);
});

test("positiveInteger rejects invalid values", () => {
  process.env.TEST_POSITIVE_INTEGER = "0";
  assert.throws(
    () => positiveInteger("TEST_POSITIVE_INTEGER", 10),
    /positive integer/
  );
});

test("mongoClientConfig keeps credentials separate and requires TLS", () => {
  const config = mongoClientConfig({
    MONGO_HOST: "db-mongodb-nyc3-12345.mongo.ondigitalocean.com",
    MONGO_USERNAME: "ipfs-app",
    MONGO_PASSWORD: "p@ss:/?#%",
    MONGO_REPLICA_SET: "db-mongodb-nyc3-12345",
  });

  assert.equal(
    config.uri,
    "mongodb+srv://db-mongodb-nyc3-12345.mongo.ondigitalocean.com/admin"
  );
  assert.deepEqual(config.options, {
    auth: { username: "ipfs-app", password: "p@ss:/?#%" },
    authSource: "admin",
    replicaSet: "db-mongodb-nyc3-12345",
    tls: true,
  });
});

test("mongoClientConfig rejects a host containing URI components", () => {
  assert.throws(
    () =>
      mongoClientConfig({
        MONGO_HOST: "mongodb+srv://db.example.com/admin",
        MONGO_USERNAME: "ipfs-app",
        MONGO_PASSWORD: "secret",
        MONGO_REPLICA_SET: "db-example",
      }),
    /cluster hostname/
  );
});

test("mongoClientConfig allows SRV to discover the replica set", () => {
  const config = mongoClientConfig({
    MONGO_HOST: "db-mongodb-nyc3-12345.mongo.ondigitalocean.com",
    MONGO_USERNAME: "ipfs-app",
    MONGO_PASSWORD: "secret",
  });

  assert.deepEqual(config.options, {
    auth: { username: "ipfs-app", password: "secret" },
    authSource: "admin",
    tls: true,
  });
});
