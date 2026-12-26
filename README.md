# DGS IPFS Pinning Service

A containerized Kubo IPFS pinning service with a controlled HTTPS API, MongoDB quota tracking, and a public NoFetch gateway.

## Services

| Service | Purpose |
| --- | --- |
| `kubo` | Official Kubo node, pinned to `ipfs/kubo:v0.43.2` |
| `app` | Bearer-authenticated pinning API |
| DigitalOcean Managed MongoDB | Pin ownership, API tokens, and quota state |
| `caddy` | HTTPS, public gateway routing, and app routing |

Ports `5001` and `8080` are internal to Docker. The public Droplet exposes only:

- TCP 80 for initial Caddy HTTP challenge
- TCP 443 for HTTPS
- TCP 4001 for Kubo
- UDP 4001 for Kubo QUIC

## Quick start

1. Copy the environment template:

   ```sh
   cp .env.example .env
   ```

2. Set `PUBLIC_DOMAIN` to the service hostname and `INITIAL_API_TOKEN` to a random secret generated separately. Configure MongoDB with the individual values from the DigitalOcean cluster's connection details:

   - `MONGO_HOST`: cluster hostname only; do not include `mongodb+srv://`, credentials, a port, or a path. Choose the private/VPC hostname only if the Droplet is in the same VPC; otherwise use the public hostname.
   - `MONGO_USERNAME` and `MONGO_PASSWORD`: the restricted database user's exact credentials. Enter the password as-is; do not URL-encode it. In `.env`, keep it single-quoted so characters such as `$` are not interpreted by Compose.
   - `MONGO_AUTH_SOURCE`: `admin` (the default).
   - `MONGO_DB`: the database the user may access (`dgsc-ipfs` by default).

   The app uses MongoDB SRV discovery and requires TLS. It supplies authentication settings as driver options, so credentials are not part of a connection URI. The driver discovers the replica set from SRV/DNS and the cluster handshake; `MONGO_REPLICA_SET` is optional if you want to specify it explicitly. No port is needed because SRV DNS provides the cluster's node addresses and ports.

   ```sh
   openssl rand -base64 48
   ```

   Keep `.env` secret and do not commit it.

3. Before relying on automatic container restarts on the Droplet, install the [Docker startup guard](#guard-docker-startup).

4. Build and start the stack:

   ```sh
   docker compose up -d --build
   docker compose logs -f
   ```

5. Use the bearer token for all pin operations:

   ```sh
   curl -H "Authorization: Bearer $INITIAL_API_TOKEN" \
     https://pin.example.com/pins
   ```

Pin by CID:

```sh
curl -X POST \
  -H "Authorization: Bearer $INITIAL_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cid":"CID_TO_PIN","name":"example"}' \
  https://pin.example.com/pins
```

Upload and pin a file:

```sh
curl -X POST \
  -H "Authorization: Bearer $INITIAL_API_TOKEN" \
  -F "file=@example.png" \
  -F "name=example-image" \
  https://pin.example.com/pins
```

List, inspect, and remove pins:

```sh
curl -H "Authorization: Bearer $INITIAL_API_TOKEN" https://pin.example.com/pins
curl -H "Authorization: Bearer $INITIAL_API_TOKEN" https://pin.example.com/pins/REQUEST_ID
curl -X DELETE -H "Authorization: Bearer $INITIAL_API_TOKEN" \
  https://pin.example.com/pins/REQUEST_ID
```

Public gateway URLs:

```text
https://pin.example.com/ipfs/<CID>
https://pin.example.com/ipns/<NAME>
```

The public gateway is configured with `Gateway.NoFetch=true`, so it does not retrieve arbitrary content from other nodes.

## Pin safety and limits

Pin changes are serialized by one app instance. The `app_lock` Docker volume prevents two instances in the **same Compose project on the same Docker host** from running at once. Do not run another app instance using a different Compose project, Docker host, or lock volume against the same MongoDB and Kubo node, and do not modify Kubo pins directly while the service is running. Those operations bypass the lock.

Quota is charged separately to each owner for the encoded, unique blocks reachable from each pinned root. Duplicate references to the same root by the same owner count once; different roots are charged separately even when they share blocks. `MAX_UPLOAD_BYTES` limits the incoming file size (default 100,000,000 bytes). `MAX_PIN_BYTES` limits the measured DAG size for a new file or CID (default 100,000,000 bytes), and `MAX_DAG_BLOCKS` limits its distinct blocks (default 100,000). DAG encoding overhead means a file just below the upload limit may exceed the pin limit. Once eight pin changes are waiting, additional changes receive HTTP 503; retry later.

Uploads are spooled to the app container's temporary filesystem, so the Droplet's root disk needs enough free space for an upload. Remote CID traversal is stopped when the observed size, block-count limit, or timeout is reached. Kubo may already have fetched and cached blocks before cancellation, so these limits and owner quotas are **not a hard physical disk limit**. Monitor both the Kubo volume and root filesystem. Failed requests may leave unpinned cached blocks; Kubo garbage collection is separate. Do not run manual garbage collection concurrently with pin operations.

Pin and delete intents are stored before changing Kubo. On startup and before later changes, the app retries unfinished operations; if recovery fails, it reports an error rather than proceeding with more changes. A client that receives an error or loses its connection should inspect its pin list before retrying: an interrupted operation may complete during recovery.

### Upgrading an existing deployment

**Back up and test restoring both MongoDB and the Kubo volume before deploying this version.** On first startup, the app measures the full DAG for each legacy pin, updates its metadata and quota accounting, creates a uniqueness index, and verifies that recorded roots are pinned. Startup can take time and requires MongoDB and Kubo to be available. A legacy pin exceeding `MAX_PIN_BYTES` or `MAX_DAG_BLOCKS` prevents startup; review it and, if appropriate, increase those limits before retrying. Duplicate legacy records for the same owner and CID also cause startup to fail for manual review; they are not automatically deleted. Quota totals can change because the previous version could count only a root block for CID pins.

To avoid removing pins that may have existed independently of the API, legacy pins and pins already present in Kubo before an API request are preserved in Kubo when their API records are deleted. An existing direct pin is upgraded to a recursive pin and retained as recursive after deletion. Their blocks may continue to occupy space. Investigate such pins manually before any later cleanup; never unpin them blindly.

## Kubo persistence

The DigitalOcean Block Storage volume must be mounted on the Droplet at `/mnt/dgsc_ipfs` before starting Compose. It is bind-mounted into Kubo and stores:

- The Kubo repository
- The Kubo peer identity
- Kubo configuration
- Pinned blocks

Verify the mount with `findmnt --mountpoint /mnt/dgsc_ipfs` before starting the stack. If the mount is missing, Docker may write Kubo data to the Droplet's root disk instead. The current `StorageMax` is 10 GB, leaving room on a 20 GB volume for repository and filesystem overhead. Kubo is limited to 2 CPUs and 3 GB of memory, with Go's memory target set to 2500 MiB. Do not remove or reformat the volume when recreating the container.

### Guard Docker startup

On the systemd-based Droplet, install the Docker service drop-in below to require the mounted DigitalOcean volume before Docker starts or automatically restarts containers. It checks both the exact mount point and the expected device, `/dev/disk/by-id/scsi-0DO_Volume_dgsc-ipfs`. If either check fails, Docker fails to start rather than starting Kubo against the root filesystem.

**This is a Docker-wide dependency:** every container on the Droplet will be unavailable if the volume is unavailable at Docker startup. Restarting Docker to activate the guard interrupts running containers. If other applications use Docker, plan for this outage. The guard does not prevent an administrator from unmounting or detaching the volume after Docker has started; do not do so while Kubo is running. It also does not protect a Docker daemon started outside this systemd service.

From the project directory on the Droplet, first check the current volume without changing it:

```sh
findmnt --mountpoint /mnt/dgsc_ipfs
sh deployment/ipfs-volume-guard.sh /mnt/dgsc_ipfs /dev/disk/by-id/scsi-0DO_Volume_dgsc-ipfs
```

The guard prints nothing and exits successfully when the mount is correct. If either command fails, stop and investigate; do not format the volume. Then install the guard and systemd drop-in:

```sh
sudo install -m 755 deployment/ipfs-volume-guard.sh /usr/local/sbin/ipfs-volume-guard
sudo install -d -m 755 /etc/systemd/system/docker.service.d
sudo install -m 644 deployment/ipfs-volume-guard.conf /etc/systemd/system/docker.service.d/ipfs-volume-guard.conf
sudo systemctl daemon-reload
sudo systemctl restart docker
```

After the restart, verify the guard and service:

```sh
sudo systemctl is-active docker
sudo systemctl show docker -p RequiresMountsFor -p ExecStartPre
docker compose ps
curl -fsS https://YOUR_DOMAIN/health/ready
```

If Docker cannot start, inspect `sudo journalctl -u docker -b --no-pager` and verify the volume with `findmnt --mountpoint /mnt/dgsc_ipfs`. Restore the correct mount before retrying `sudo systemctl reset-failed docker` and `sudo systemctl start docker`. Do not reformat the volume. If necessary after Docker is running, use `docker compose up -d` from the project directory to start the stack.

## Monitoring

DigitalOcean Uptime can check the public `/health/ready` endpoint from outside the Droplet. The endpoint checks MongoDB and Kubo's RPC API; the external check also depends on HTTPS and Caddy. A prolonged failure of any of these can trigger an alert, but a short container restart between checks may not. It does not independently check the public gateway or report which container restarted.

1. In [DigitalOcean Uptime](https://cloud.digitalocean.com/insights/uptime/checks), create an HTTPS check for `https://YOUR_DOMAIN/health/ready`. Choose monitoring regions and create a **Downtime** alert with a 5-minute window and an email recipient. An optional **SSL Cert Expire** alert can warn 14 days before expiry. An HTTPS response outside the 200–299 range counts as an outage.
2. Verify that the DigitalOcean metrics agent is running on the Droplet with `systemctl is-active do-agent`. If it is not installed, follow [DigitalOcean's agent installation instructions](https://docs.digitalocean.com/products/insights/how-to/install-metrics-agent/). The agent sends system telemetry to DigitalOcean.
3. In [DigitalOcean Insights](https://cloud.digitalocean.com/insights/metrics), select the Droplet and examine `do.droplets.disk_utilization`, filtering by `filesystem.mountpoint = /mnt/dgsc_ipfs`. Confirm that it reports the mounted volume and matches `df -h /mnt/dgsc_ipfs`.
4. Create an Insights alert rule for this Droplet and filesystem using the disk utilization metric: at or above 70% for 5 minutes, notifying a verified email contact. Add a critical rule at 85% if desired. **Verify the alert rule itself can target the volume's mount point.** If the alert UI does not support that filter, a graph filtered to the volume does not prove that the alert is volume-specific; do not rely on it as the volume alert.
5. Test notification delivery. To test the Uptime alert without stopping the service, temporarily change the check's URL to `https://YOUR_DOMAIN/__monitoring_test_not_found__`, verify that it returns HTTP 404, and wait for the downtime email. Restore `/health/ready` immediately afterward and confirm the recovery email. During that test the real endpoint is not monitored. For disk alerts, temporarily use a threshold below the volume's current usage, wait for the email, then restore the intended threshold and confirm recovery.

DigitalOcean's Uptime pricing includes 672 check-hours of credit each month; check [current pricing](https://docs.digitalocean.com/products/uptime/details/pricing/) and existing checks for potential charges. Droplet metrics and metric alerts are included at no additional cost; other Insights telemetry can have charges.

## Backups

Back up the Kubo volume, which contains the blocks and peer identity. Back up the managed MongoDB data using DigitalOcean's database backup/restore options or a database export; it contains pin ownership and API token metadata.

For a filesystem archive, stop Kubo while copying the repository:

```sh
docker compose stop kubo
sudo tar -C /mnt/dgsc_ipfs -czf "$PWD/kubo-data.tar.gz" .
docker compose start kubo
```

Also consider taking a DigitalOcean Volume snapshot and testing restore procedures.

## Security

- Never expose Kubo port `5001`.
- Never commit `.env`.
- Store `INITIAL_API_TOKEN` and the MongoDB username/password as secrets on DigitalOcean.
- Use one strong random token until API users and scoped token creation are implemented.
- Restrict the Droplet firewall to 22, 80, 443, 4001/tcp, and 4001/udp where SSH access is permitted.
- Recreate the stack without changing or reformatting the mounted `/mnt/dgsc_ipfs` volume to preserve Kubo identity and content.

## Development

```sh
npm install
npm test
docker compose config
```

The MongoDB integration tests in `test/pins.test.js` run when `TEST_MONGO_URI` points to an isolated local test service; the Kubo integration test also requires `TEST_KUBO_URL`. They create and delete temporary test databases and pins; never point them at production services.
# ipfs-node
