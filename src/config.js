export function required(name, env = process.env) {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function positiveInteger(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export function adminOwnerUpdate(defaultCapacityBytes, adminCapacityBytes) {
  return {
    $setOnInsert: {
      ownerId: "admin",
      name: "Administrator",
      status: "active",
      ...(adminCapacityBytes === undefined ? { capacityBytes: defaultCapacityBytes } : {}),
      volumeBytes: 0,
      createdAt: new Date(),
    },
    ...(adminCapacityBytes === undefined ? {} : { $set: { capacityBytes: adminCapacityBytes } }),
  };
}

export function mongoClientConfig(env = process.env) {
  const host = required("MONGO_HOST", env);
  const hostnamePattern =
    /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
  if (!hostnamePattern.test(host)) {
    throw new Error("MONGO_HOST must be a cluster hostname without a scheme, port, or path");
  }

  const options = {
    auth: {
      username: required("MONGO_USERNAME", env),
      password: required("MONGO_PASSWORD", env),
    },
    authSource: env.MONGO_AUTH_SOURCE || "admin",
    tls: true,
  };

  const replicaSet = env.MONGO_REPLICA_SET?.trim();
  if (replicaSet) options.replicaSet = replicaSet;

  return { uri: `mongodb+srv://${host}/admin`, options };
}
