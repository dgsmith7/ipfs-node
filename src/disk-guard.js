import { statfs } from "node:fs/promises";
import { PinError } from "./pins.js";

export function createDiskGuard({ volumePath, uploadPath, guestStopPercent, adminStopPercent, logger, readStat = statfs }) {
  if (!volumePath || !uploadPath ||
      !Number.isInteger(guestStopPercent) || guestStopPercent < 1 || guestStopPercent > 100 ||
      !Number.isInteger(adminStopPercent) || adminStopPercent < guestStopPercent || adminStopPercent > 100) {
    throw new Error("Invalid disk safety configuration");
  }

  async function measure() {
    const filesystems = [
      { name: "kubo-volume", path: volumePath },
      { name: "upload-filesystem", path: uploadPath },
    ];
    let readings;
    try {
      readings = await Promise.all(filesystems.map(async (filesystem) => {
        const stats = await readStat(filesystem.path, { bigint: true });
        if (typeof stats.blocks !== "bigint" || typeof stats.bavail !== "bigint" ||
            typeof stats.bsize !== "bigint" || stats.bsize <= 0n ||
            stats.blocks <= 0n || stats.bavail < 0n || stats.bavail > stats.blocks ||
            stats.blocks * stats.bsize > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error(`Invalid filesystem statistics for ${filesystem.name}`);
        }
        return {
          name: filesystem.name,
          total: stats.blocks,
          used: stats.blocks - stats.bavail,
          totalBytes: Number(stats.blocks * stats.bsize),
          availableBytes: Number(stats.bavail * stats.bsize),
        };
      }));
    } catch (error) {
      logger.error({ err: error }, "Disk capacity check failed");
      throw new PinError("Storage capacity check unavailable", 503);
    }

    return readings;
  }

  async function requireSpace(ownerId) {
    const limit = ownerId === "admin" ? adminStopPercent : guestStopPercent;
    for (const reading of await measure()) {
      if (reading.used * 100n >= reading.total * BigInt(limit)) {
        logger.warn({
          filesystem: reading.name,
          usedPercent: Number(reading.used * 10000n / reading.total) / 100,
          thresholdPercent: limit,
        }, "Pin request blocked by disk capacity threshold");
        throw new PinError("Storage capacity threshold reached", 503);
      }
    }
  }

  async function storageSummary() {
    const readings = await measure();
    return Object.fromEntries(readings.map((reading) => [reading.name, {
      totalBytes: reading.totalBytes,
      availableBytes: reading.availableBytes,
      usedPercent: Number(reading.used * 10000n / reading.total) / 100,
    }]));
  }

  return { requireSpace, storageSummary };
}
