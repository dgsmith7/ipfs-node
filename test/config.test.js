import test from "node:test";
import assert from "node:assert/strict";
import { positiveInteger } from "../src/config.js";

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
