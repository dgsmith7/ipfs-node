import crypto from "node:crypto";

export class PinError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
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

export function createPinService({
  users, pins, kubo, maxPinBytes, maxDagBlocks, guestCapacityBytes,
  guestAccountCapacityBytes = 250000000, diskGuard,
}) {
  if (!Number.isSafeInteger(guestCapacityBytes) || guestCapacityBytes <= 0) {
    throw new Error("Invalid guest storage capacity");
  }
  if (!Number.isSafeInteger(guestAccountCapacityBytes) || guestAccountCapacityBytes <= 0) {
    throw new Error("Invalid guest account capacity");
  }
  if (!diskGuard || typeof diskGuard.requireSpace !== "function") {
    throw new Error("Disk safety guard is required");
  }

  async function volume(ownerId) {
    const records = await pins.find({ ownerId, status: { $in: ["pinning", "pinned"] } }).toArray();
    let total = 0;
    for (const record of records) {
      if (!Number.isSafeInteger(record.sizeBytes) || record.sizeBytes < 0 ||
          !Number.isSafeInteger(total + record.sizeBytes)) {
        throw new Error(`Invalid pin size for ${record.requestId}`);
      }
      total += record.sizeBytes;
    }
    return total;
  }

  async function updateVolume(ownerId) {
    const volumeBytes = await volume(ownerId);
    const result = await users.updateOne({ ownerId }, { $set: { volumeBytes, updatedAt: new Date() } });
    if (result.matchedCount !== 1) throw new Error(`Missing owner for pin records: ${ownerId}`);
  }

  async function completePin(record) {
    if (!await kubo.isPinned(record.canonicalCid)) await kubo.pinAdd(record.canonicalCid);
    await updateVolume(record.ownerId);
    const result = await pins.updateOne(
      { _id: record._id, status: "pinning" },
      { $set: { status: "pinned", updatedAt: new Date() } }
    );
    if (result.matchedCount !== 1) throw new Error(`Could not finalize pin ${record.requestId}`);
  }

  async function completeDelete(record) {
    const remaining = await pins.countDocuments({
      canonicalCid: record.canonicalCid,
      status: { $in: ["pinning", "pinned"] },
    });
    if (remaining === 0 && record.managed && await kubo.isPinned(record.canonicalCid)) {
      await kubo.pinRemove(record.canonicalCid);
    }
    await updateVolume(record.ownerId);
    const result = await pins.deleteOne({ _id: record._id, status: "deleting" });
    if (result.deletedCount !== 1) throw new Error(`Could not finalize deletion ${record.requestId}`);
  }

  async function recover() {
    const pending = await pins.find({ status: { $in: ["pinning", "deleting"] } }).toArray();
    for (const record of pending) {
      if (record.status === "pinning") await completePin(record);
      else await completeDelete(record);
    }
  }

  async function initialize() {
    const records = await pins.find({}).toArray();
    const owners = new Set();
    const seen = new Set();
    const preserve = new Set();
    const measured = new Map();
    const migrations = [];

    for (const record of records) {
      if (!record.ownerId || !record.requestId || !record.cid ||
          !["pinned", "pinning", "deleting"].includes(record.status)) {
        throw new Error(`Invalid existing pin record: ${record.requestId || record._id}`);
      }
      const canonicalCid = await kubo.canonicalCid(record.cid);
      const key = JSON.stringify([record.ownerId, canonicalCid]);
      if (seen.has(key)) throw new Error(`Duplicate existing pins for owner ${record.ownerId} and CID ${canonicalCid}`);
      seen.add(key);
      owners.add(record.ownerId);

      if (record.sizeVersion !== 1) {
        if (record.status !== "pinned") throw new Error(`Cannot migrate incomplete pin ${record.requestId}`);
        if (!measured.has(canonicalCid)) {
          try {
            measured.set(canonicalCid, await kubo.statCid(canonicalCid, maxPinBytes, maxDagBlocks));
          } catch (error) {
            throw new Error(`Cannot verify legacy pin ${record.requestId}: ${error.message}`, { cause: error });
          }
        }
        preserve.add(canonicalCid);
        migrations.push({
          id: record._id,
          canonicalCid,
          sizeBytes: measured.get(canonicalCid).size,
          managed: false,
        });
      } else if (record.canonicalCid !== canonicalCid || typeof record.managed !== "boolean" ||
                 !Number.isSafeInteger(record.sizeBytes) || record.sizeBytes < 0) {
        throw new Error(`Invalid pin metadata for ${record.requestId}`);
      } else if (!record.managed) {
        preserve.add(canonicalCid);
      }
    }

    for (const ownerId of owners) {
      if (!await users.findOne({ ownerId })) throw new Error(`Missing owner for pin records: ${ownerId}`);
    }
    for (const migration of migrations) {
      await pins.updateOne(
        { _id: migration.id },
        { $set: {
          canonicalCid: migration.canonicalCid,
          sizeBytes: migration.sizeBytes,
          sizeVersion: 1,
          managed: migration.managed,
        } }
      );
    }
    for (const canonicalCid of preserve) {
      await pins.updateMany({ canonicalCid, managed: true }, { $set: { managed: false } });
    }
    await pins.createIndex({ ownerId: 1, canonicalCid: 1 }, { unique: true, name: "owner_canonical_cid" });
    await recover();
    const checked = new Set();
    for (const record of await pins.find({ status: "pinned" }).toArray()) {
      if (checked.has(record.canonicalCid)) continue;
      checked.add(record.canonicalCid);
      if (!await kubo.isPinned(record.canonicalCid)) await kubo.pinAdd(record.canonicalCid);
    }
    for (const user of await users.find({}).toArray()) await updateVolume(user.ownerId);
  }

  async function requireActiveOwner(ownerId) {
    const owner = await users.findOne({ ownerId });
    if (!owner || owner.status !== "active") throw new PinError("Account is not active", 403);
    return owner;
  }

  async function provisionGuest(ownerId) {
    if (typeof ownerId !== "string" ||
        !/^guest_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(ownerId)) {
      throw new PinError("Invalid guest owner ID", 400);
    }
    let owner;
    try {
      owner = await users.findOneAndUpdate({ ownerId }, {
        $setOnInsert: {
          ownerId, kind: "guest", status: "active", capacityBytes: guestAccountCapacityBytes,
          volumeBytes: 0, createdAt: new Date(),
        },
      }, { upsert: true, returnDocument: "after" });
    } catch (error) {
      if (error.code !== 11000 || error.keyPattern?.ownerId !== 1) throw error;
      owner = await users.findOne({ ownerId });
    }
    if (!owner || owner.kind !== "guest" || owner.status !== "active" ||
        !Number.isSafeInteger(owner.capacityBytes) || owner.capacityBytes <= 0) {
      throw new PinError("Guest owner cannot be provisioned", 409);
    }
    return { ownerId: owner.ownerId, capacityBytes: owner.capacityBytes };
  }

  async function storageSummary() {
    const [admin, adminUsed, guestUsed] = await Promise.all([
      users.findOne({ ownerId: "admin" }),
      volume("admin"),
      volume({ $ne: "admin" }),
    ]);
    if (!admin || !Number.isSafeInteger(admin.capacityBytes) || admin.capacityBytes <= 0) {
      throw new Error("Invalid storage capacity for admin");
    }
    return {
      admin: { usedBytes: adminUsed, capacityBytes: admin.capacityBytes },
      guests: { usedBytes: guestUsed, capacityBytes: guestCapacityBytes },
    };
  }

  async function create(ownerId, cid, name) {
    await recover();
    const owner = await requireActiveOwner(ownerId);
    const canonicalCid = await kubo.canonicalCid(cid);
    const existing = await pins.findOne({ ownerId, canonicalCid });
    if (existing) return publicPin(existing);

    await diskGuard.requireSpace(ownerId);
    const used = await volume(ownerId);
    if (!Number.isSafeInteger(owner.capacityBytes) || owner.capacityBytes <= 0) {
      throw new Error(`Invalid storage capacity for owner ${ownerId}`);
    }
    let remaining = Math.max(0, owner.capacityBytes - used);
    if (ownerId !== "admin") {
      const guestUsed = await volume({ $ne: "admin" });
      remaining = Math.min(remaining, Math.max(0, guestCapacityBytes - guestUsed));
    }
    const { size } = await kubo.statCid(canonicalCid, Math.min(remaining, maxPinBytes), maxDagBlocks);
    const sibling = await pins.findOne({ canonicalCid });
    const managed = sibling ? sibling.managed :
      !(await kubo.isPinned(canonicalCid) || await kubo.isDirectlyPinned(canonicalCid));
    const now = new Date();
    const record = {
      requestId: crypto.randomUUID(),
      cid,
      canonicalCid,
      name: String(name || cid).slice(0, 255),
      ownerId,
      status: "pinning",
      sizeBytes: size,
      sizeVersion: 1,
      managed,
      createdAt: now,
      updatedAt: now,
    };
    const result = await pins.insertOne(record);
    record._id = result.insertedId;
    await completePin(record);
    return publicPin({ ...record, status: "pinned" });
  }

  async function remove(ownerId, requestId) {
    await recover();
    const record = await pins.findOne({ requestId, ownerId, status: "pinned" });
    if (!record) throw new PinError("Pin request not found", 404);
    const result = await pins.updateOne(
      { _id: record._id, status: "pinned" },
      { $set: { status: "deleting", updatedAt: new Date() } }
    );
    if (result.matchedCount !== 1) throw new Error(`Could not mark pin ${requestId} for deletion`);
    await completeDelete(record);
    return { requestid: requestId, status: "unpinned" };
  }

  return {
    initialize, create, remove, publicPin, requireActiveOwner, provisionGuest, storageSummary,
    diskSummary: diskGuard.storageSummary, requirePinCapacity: diskGuard.requireSpace,
  };
}
