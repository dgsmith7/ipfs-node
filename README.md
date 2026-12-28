# Smitty's IPFS node and pinning API

A private, invitation-oriented pinning service for art on IPFS. This repository contains the Kubo node, pinning API, gateway, and deployment configuration. The separate [portal repository](https://github.com/dgsmith7/dgs-ipfs-service) contains the website and artist and administrator interfaces.

**Launch guidance:** portal invitation delivery is opt-in and disabled by default. Before enabling it or sending invitations, complete the production security, SMTP, origin-isolation, backup/restore, and external monitoring checks described here and in the portal README.

## Finding your way around

| Path | Purpose |
| --- | --- |
| `src/` | API routes, configuration, Kubo client, pin accounting, and disk guards |
| `test/` | Unit and optional isolated-service integration tests |
| `docker-compose.yml`, `Dockerfile` | Node, API, and Caddy stack |
| `docker-compose.portal*.yml` | Optional portal, authentication, preview gateway, and Zelle QR overlays |
| `Caddyfile`, `Caddyfile.portal`, `Caddyfile.preview` | API/gateway, portal, and optional preview routing |
| `container-init.d/` | Kubo configuration and RPC authorization |
| `deployment/` | Systemd volume guard for the Droplet |
| `.env.example` | Non-secret API configuration template |

This README covers [setup](#base-stack-setup), [API access](#api-tokens), [portal integration](#optional-portal), [storage safety](#pin-safety-and-limits), [monitoring](#monitoring), [backups](#backups), and [development](#development).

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

## Base stack setup

These steps describe the node and API stack, not a complete portal launch. For an existing node, follow [Upgrading an existing deployment](#upgrading-an-existing-deployment) first. Never reformat or replace the existing Kubo volume.

1. Copy the environment template:

   ```sh
   cp .env.example .env
   ```

2. Set `PUBLIC_DOMAIN` to the service hostname and `INITIAL_API_TOKEN` to a random secret generated separately. Also set `KUBO_RPC_TOKEN` to a different random 43-character base64url secret. For example, generate the latter privately with:

   ```sh
   openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
   ```

   Configure MongoDB with the individual values from the DigitalOcean cluster's connection details:

   - `MONGO_HOST`: cluster hostname only; do not include `mongodb+srv://`, credentials, a port, or a path. Choose the private/VPC hostname only if the Droplet is in the same VPC; otherwise use the public hostname.
   - `MONGO_USERNAME` and `MONGO_PASSWORD`: the restricted database user's exact credentials. Enter the password as-is; do not URL-encode it. In `.env`, keep it single-quoted so characters such as `$` are not interpreted by Compose.
   - `MONGO_AUTH_SOURCE`: `admin` (the default).
   - `MONGO_DB`: the database the user may access (`dgsc-ipfs` by default).

   The app uses MongoDB SRV discovery and requires TLS. It supplies authentication settings as driver options, so credentials are not part of a connection URI. The driver discovers the replica set from SRV/DNS and the cluster handshake; `MONGO_REPLICA_SET` is optional if you want to specify it explicitly. No port is needed because SRV DNS provides the cluster's node addresses and ports.

   Keep `.env` secret and do not commit it.

   Kubo uses its own RPC authorization with a limited-path service token. The init script replaces Kubo's `API.Authorizations` with the service entry on every startup: inspect and reconcile any existing entries before upgrading. The token is also written into the Kubo repository configuration and its backups; protect the volume and backups as secrets. Kubo's version endpoint is always accessible, and its metrics endpoint is internal but is not protected by these RPC rules. Continue to restrict Docker/host access and never publish port 5001. Rotate the secret in the protected environment and recreate Kubo and the app together. Host or Docker administrators can still reach or change the configuration. Validate access from outside the deployed Droplet before relying on these protections.

3. Prepare the separate disk-monitor directory as described in [Disk capacity safeguards](#disk-capacity-safeguards). The app cannot start without it.

4. Before relying on automatic container restarts on the Droplet, install the [Docker startup guard](#guard-docker-startup).

5. Build and start the stack:

   ```sh
   docker compose up -d --build
   docker compose logs -f
   ```

6. Use the bearer token for all pin operations. The examples below assume `INITIAL_API_TOKEN` has been securely set in your shell; Compose reading `.env` does not export it to your shell.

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

Upload a directory as one recursively pinned root:

```sh
curl -X POST \
  -H "Authorization: Bearer $INITIAL_API_TOKEN" \
  -F 'files=@metadata/1.json;filename=1.json' \
  -F 'files=@metadata/7.json;filename=7.json' \
  -F 'files=@metadata/sub/other.json;filename=sub%2Fother.json' \
  -F 'name=collection-metadata' \
  https://pin.example.com/pins/directory
```

Each `files` part supplies a file and its UTF-8 percent-encoded relative path in the multipart `filename`: use JavaScript's `encodeURIComponent(path)` or Python's `urllib.parse.quote(path, safe="")`. Encode literal `%` as `%25` to preserve it. The HTTP 202 response is the usual pin record; its `cid` is the directory root, so the example file is addressable as `ipfs://<cid>/7.json`. Nested paths are supported. Send at least one file and at most 1,000; empty directories cannot be represented. Decoded paths must be relative, use `/` separators, have no drive prefix, empty, `.` or `..` components, backslashes or control characters, and contain no duplicates or file/directory conflicts. Paths are limited to 32 components, 255 UTF-8 bytes per component and 1,024 UTF-8 bytes overall. `name` is optional and limited to 255 characters.

The sum of file bytes must not exceed `MAX_UPLOAD_BYTES`, regardless of multipart overhead. The resulting directory DAG is also subject to `MAX_PIN_BYTES`, `MAX_DAG_BLOCKS`, owner quota and disk safeguards. It is charged and managed as a single root; files referenced inside metadata are not automatically pinned. A different file, filename or directory structure changes the immutable root CID. If the connection is lost, the operation may still complete: inspect your pin records before retrying.

List, inspect, and remove pins:

```sh
curl -H "Authorization: Bearer $INITIAL_API_TOKEN" https://pin.example.com/pins
curl -H "Authorization: Bearer $INITIAL_API_TOKEN" https://pin.example.com/pins/REQUEST_ID
curl -X DELETE -H "Authorization: Bearer $INITIAL_API_TOKEN" \
  https://pin.example.com/pins/REQUEST_ID
```

The list returns up to 100 records in `results`, a per-page `count`, and a `next` cursor. If `next` is not null, pass it unchanged as the `before` query parameter (URL-encoded) until `next` is null. Records are ordered newest first; concurrent pin changes can affect subsequent pages, so the listing is not a snapshot.

### API tokens

The initial admin token can create individually named tokens for the same owner. Token values are returned **only once**, at creation; save them as secrets. They are stored as hashes, not plaintext. Each token can be listed and revoked independently:

```sh
curl -X POST -H "Authorization: Bearer $INITIAL_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"NFT factory","scopes":["pins:read","pins:write"]}' \
  https://pin.example.com/tokens
curl -H "Authorization: Bearer $INITIAL_API_TOKEN" https://pin.example.com/tokens
curl -X DELETE -H "Authorization: Bearer $INITIAL_API_TOKEN" \
  https://pin.example.com/tokens/TOKEN_ID
```

`pins:read` permits listing and inspecting pins; `pins:write` permits creating and removing pins and, for compatibility, also permits reading them. `tokens:manage` permits managing the owner's non-admin tokens and delegating only scopes the calling token has. It is powerful: a compromised management token could create additional tokens or revoke existing non-admin tokens. `admin:storage:read` permits only the private storage and node monitoring summaries; only an admin-scoped token can grant it. Admin-scoped tokens cannot be created through this endpoint or revoked by a non-admin token. Tokens cannot manage another owner's tokens. The list includes revoked tokens and returns up to 100 per page in descending token ID order. When `next` is not null, request `/tokens?before=NEXT` using that value to retrieve the next page.

The initial admin token remains a bootstrap credential; store it securely and use a narrower token for applications. It is inserted only when its database record does not already exist. Changing `INITIAL_API_TOKEN` in the environment does **not** rotate an existing token. Revoking the initial admin token without another admin credential requires database intervention to regain admin access.

The API provides guest provisioning; the separate portal handles invitations and registration. Only an active `admin` owner using an admin-scoped token can grant the `guests:provision` scope. A token with that scope can create guest owners, so keep it server-side, protect it as a secret, and revoke it if compromised; it cannot manage tokens or pins by itself. Do not configure production provisioning or send invitations until the full workflow is ready for launch.

`PUT /admin/guests/guest_UUID` requires that scoped token or the active `admin` owner's admin-scoped token. `UUID` must be a lowercase version-4 UUID; the caller must generate and persist it securely before the first attempt and reuse it for retries. Send no request fields. The response is `{"ownerId":"guest_UUID","capacityBytes":250000000}` (using the stored quota). Repeating the request leaves an existing active provisioned guest unchanged; a disabled or incompatible owner returns HTTP 409 and is never reactivated or overwritten. A successful response alone does not create portal credentials or access tokens.

`GET /account` requires pin-read access and returns the active owner's `usedBytes` and `capacityBytes`. The quota is logical usage and does not guarantee that the shared guest budget or physical disk has room.

The optional portal dashboard uses a **dedicated** token with only the `guests:portal` scope, issued by an active administrator for owner `admin`. With that token and an `X-Guest-Owner: guest_UUID` header, `/account`, `/pins`, and `/tokens` act on the specified active guest; they never act on the administrator. This credential can act for **all guests**, including creating or revoking their API tokens. Keep it only on the trusted portal server, separate from the provisioning and monitoring tokens, and revoke it if compromised. It cannot itself grant administrative or portal scopes. The scope cannot be combined with other scopes at issuance. The portal must validate the logged-in guest session before selecting the owner; never accept an owner ID from the browser.

Guest administration uses a separate dedicated `guests:manage` scope for reading guest usage and changing an individual guest's quota or API access state. It is issued only by an active administrator and cannot be combined with other scopes. Protect this credential: it can change access and quotas for every guest. The portal coordinates API access with its login and session state; do not change access directly through the API without also reconciling the portal. Disabling an API owner suspends its tokens without revoking them and preserves its pins; requests already in progress may complete. Changing a quota does not remove existing pins, even if usage exceeds the new limit. Verify the complete workflow and its credentials before production use.

For private storage monitoring, `GET /admin/storage` requires an active owner and an admin-scoped or `admin:storage:read` bearer token. It returns admin and combined guest logical quota usage, Kubo's reported repository size and storage target, and Kubo-volume and upload-filesystem capacity:

```sh
curl -H "Authorization: Bearer $INITIAL_API_TOKEN" https://pin.example.com/admin/storage
```

These are point-in-time figures and can change during pin operations. The repository size and target are not filesystem usage or a hard disk limit. Filesystem usage uses the same available-block basis as the disk safeguards; it includes blocks reserved by the filesystem and may differ from `df`. Continue using independent disk alerts; the dashboard is not an alerting system.

`GET /admin/node` uses the same monitoring scope and returns Kubo's peer count, bandwidth, process start time and version, plus pin record status and a comparison with recursive Kubo roots. Shared roots are compared once. An unmatched Kubo root can be a legitimate pre-existing or built-in pin, not necessarily a problem; never remove one based on the count. The comparison is not an atomic snapshot and does not check every block. Pending operations record a failed-attempt marker until successful recovery; this is not a history of all failures, and failures before a pin intent exists are not counted. Peer count and provider discovery do not measure independently retained copies.

Public gateway URLs:

```text
https://pin.example.com/ipfs/<CID>
https://pin.example.com/ipns/<NAME>
```

The public gateway is configured with `Gateway.NoFetch=true`, so it does not retrieve arbitrary content from other nodes.

### Optional portal

The [portal repository](https://github.com/dgsmith7/dgs-ipfs-service) contains the public pages, artist dashboard, administrator interface, and image build instructions. It is not included in the default Compose stack. The public-only overlay routes a separate hostname to the portal image:

The node's `.env.example` lists the portal settings, including Gmail SMTP. On an existing deployment, add the needed settings to the protected `.env` rather than replacing it or changing existing credentials. Generate and back up a separate `PORTAL_AUTH_KEY`; create the scoped portal API tokens individually after the updated API is available. The administrator password and authenticator are set during interactive enrollment, not in `.env`. Keep guest and delivery flags disabled until the launch checks are complete. For Gmail, use an app password and verify actual sending before enabling invitations.

```sh
PORTAL_DOMAIN=portal.example.com docker compose -f docker-compose.yml -f docker-compose.portal.yml config
```

Set `PORTAL_DOMAIN` to a hostname **different from** `PUBLIC_DOMAIN`, with DNS pointing to the Droplet before enabling the overlay. The gateway, API, and health URLs remain on `PUBLIC_DOMAIN`; portal and gateway content have different browser origins. Before enabling the overlay, ensure DNS is ready, the image is available on the host, and the backup/restore procedure has been tested. Caddy obtains the portal certificate after the site is enabled; verify HTTPS before use. This public portal overlay does not enable administrator authentication. Separating hostnames alone does not replace CSRF and cookie protections. Compose `config` output contains interpolated secrets; do not share it.

The separate `docker-compose.portal-auth.yml` overlay configures opt-in administrator authentication and guest access; it is not enabled by the public overlay. The optional `docker-compose.portal-zelle.yml` overlay mounts a private cropped QR image read-only and publishes it on the donation page. Consult the portal README for configuration, privacy implications, and launch checks.

### Isolated artist previews

The optional `docker-compose.portal-preview.yml` overlay adds a separate HTTPS gateway for artist dashboard links. Set `PORTAL_PREVIEW_DOMAIN` to its DNS hostname and `PORTAL_PREVIEW_ORIGIN` to the corresponding `https://` origin. Also set `PORTAL_PUBLIC_API_ORIGIN` to the actual public API origin. The preview hostname must differ from both the portal and API hostnames. Point its DNS record at the Droplet before enabling the overlay, and include this overlay alongside the portal and authentication overlays on subsequent Compose commands. Retain the Zelle overlay as well if using the QR.

The preview gateway accepts only `GET` and `HEAD` requests under `/ipfs/` and proxies them to the internal Kubo gateway; it does not expose Kubo RPC or the pinning API. Kubo's `Gateway.NoFetch` setting still applies. HTTPS certificates are managed by Caddy. Verify DNS, TLS, allowed content and blocked API/RPC paths after deployment. IPFS content can run scripts, and different content on the preview gateway shares an origin; only open content you trust. This separation is not a guarantee of isolation between previewed artworks.

## Pin safety and limits

Pin changes are serialized by one app instance. The `app_lock` Docker volume prevents two instances in the **same Compose project on the same Docker host** from running at once. Do not run another app instance using a different Compose project, Docker host, or lock volume against the same MongoDB and Kubo node, and do not modify Kubo pins directly while the service is running. Those operations bypass the lock.

Quota is charged separately to each owner for the encoded, unique blocks reachable from each pinned root. Duplicate references to the same root by the same owner count once; different roots are charged separately even when they share blocks. `MAX_UPLOAD_BYTES` limits the incoming file size, or the aggregate file bytes in one directory upload (default 100,000,000 bytes). `MAX_PIN_BYTES` limits the measured DAG size for a new file, directory or CID (default 100,000,000 bytes), and `MAX_DAG_BLOCKS` limits its distinct blocks (default 100,000). DAG encoding overhead means an upload just below the upload limit may exceed the pin limit. Once eight pin changes are waiting, additional changes receive HTTP 503; retry later.

The initial configuration in `.env.example` sets `ADMIN_CAPACITY_BYTES=6000000000` (6 GB) for the `admin` owner and `GUEST_CAPACITY_BYTES=2000000000` (2 GB) shared across all other owners. Each guest is also subject to their own `capacityBytes` quota; shared CIDs are charged to each guest separately. `GUEST_ACCOUNT_CAPACITY_BYTES` defaults to 250,000,000 bytes for newly provisioned guests only; changing it does not alter existing guest quotas or reserve space in the shared budget. Change these environment values and recreate the app to adjust the budgets. `ADMIN_CAPACITY_BYTES` overrides the admin's stored quota at each app startup, including for an existing account. If it is unset, an existing admin quota is left unchanged, while `DEFAULT_CAPACITY_BYTES` (default 1 GB) sets the capacity of a newly created admin. Lowering a quota does not remove existing pins, but can prevent new ones. These accounting limits do not reserve physical disk space for the admin and are not a physical disk cap.

Uploads are spooled to the app container's temporary filesystem, so the Droplet's root disk needs enough free space for an upload. Remote CID traversal is stopped when the observed size, block-count limit, or timeout is reached. Kubo may already have fetched and cached blocks before cancellation, so these limits and owner quotas are **not a hard physical disk limit**. Monitor both the Kubo volume and root filesystem. Failed requests may leave unpinned cached blocks; Kubo garbage collection is separate. Do not run manual garbage collection concurrently with pin operations.

### Disk capacity safeguards

Before a new pin, the API checks the Kubo volume and the filesystem holding temporary uploads. By default, new guest pins are refused at or above 85% and admin pins at or above 90% on either filesystem. Configure these with `DISK_GUEST_STOP_PERCENT` and `DISK_ADMIN_STOP_PERCENT` (integers from 1 to 100; the guest threshold cannot exceed the admin threshold). If either filesystem cannot be measured, new pins fail closed with HTTP 503. Existing duplicate-CID requests can still return their existing record; deletion is not blocked by these thresholds.

The percentage is `(total blocks - blocks available to an unprivileged process) / total blocks`, so reserved filesystem blocks count as unavailable and the percentage may differ from `df`. These are preflight checks, **not hard disk caps**: content fetched by an in-flight request or recovery of an earlier operation may still use space. They do not replace the external disk alerts. A failed recovery can still prevent a deletion for reasons unrelated to this guard.

The API reads the filesystem through an **empty directory** mounted read-only, not through the Kubo repository itself. Before deploying this version, first verify that the expected volume is mounted using the two commands in [Guard Docker startup](#guard-docker-startup). Then create the monitor directory on that volume:

```sh
sudo mkdir -m 755 /mnt/dgsc_ipfs/.capacity-monitor
```

If it already exists, verify it is an empty, accessible directory on the correct mounted volume, not a symlink; do not overwrite or remove its contents. Compose refuses to create the bind source automatically, so a missing directory prevents the app from starting. Do not create the directory on the root filesystem when the volume is missing.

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

Back up the Kubo volume, which contains blocks, peer identity, configuration, and the Kubo RPC credential. Back up the pinning and portal MongoDB databases using DigitalOcean's backup/restore options or a database export; they contain ownership, account, and token metadata. Separately protect the portal authentication key and other credentials needed for recovery. Test restoring both databases and the Kubo volume before deployment; a volume snapshot and offline block check are not a MongoDB restore test. Keep an independent copy of the art: one pinned node is not a backup or proof of permanent availability.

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
- Use separate, least-privilege API tokens for applications and portal services; keep them server-side.
- Restrict the Droplet firewall to 22, 80, 443, 4001/tcp, and 4001/udp where SSH access is permitted.
- Recreate the stack without changing or reformatting the mounted `/mnt/dgsc_ipfs` volume to preserve Kubo identity and content.

## Development

Requires Node.js 22 or newer and npm. From this repository:

```sh
npm ci
npm test
docker compose config
```

The MongoDB integration tests run when `TEST_MONGO_URI` points to an isolated local test service; the Kubo integration test also requires `TEST_KUBO_URL`. They create and delete temporary test databases and pins; never point them at production services. Tests that require these services are skipped when not configured. Compose configuration requires the relevant environment variables and can print secrets.
