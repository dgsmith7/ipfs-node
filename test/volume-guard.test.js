import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(new URL("../deployment/ipfs-volume-guard.sh", import.meta.url));

test("volume guard requires the expected device at the mount point", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ipfs-volume-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const expected = join(dir, "volume");
  const byId = join(dir, "volume-by-id");
  const wrong = join(dir, "wrong-volume");
  writeFileSync(expected, "");
  writeFileSync(wrong, "");
  symlinkSync(expected, byId);
  writeFileSync(join(bin, "mountpoint"), "#!/bin/sh\nexit \"$MOCK_MOUNTPOINT_STATUS\"\n", { mode: 0o755 });
  writeFileSync(join(bin, "findmnt"), "#!/bin/sh\n[ \"$MOCK_FINDMNT_STATUS\" = 0 ] || exit 1\nprintf '%s\\n' \"$MOCK_SOURCE\"\n", { mode: 0o755 });

  function run(source, mountpointStatus = "0", findmntStatus = "0") {
    return spawnSync("sh", [guard, "/mnt/dgsc_ipfs", byId], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        MOCK_SOURCE: source,
        MOCK_MOUNTPOINT_STATUS: mountpointStatus,
        MOCK_FINDMNT_STATUS: findmntStatus,
      },
    });
  }

  assert.equal(run(expected).status, 0);
  for (const [result, message] of [
    [run(expected, "1"), /not a mount point/],
    [run(expected, "0", "1"), /cannot determine the source/],
    [run(wrong), /not mounted from/],
    [run(join(dir, "missing")), /does not exist/],
  ]) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }
});
