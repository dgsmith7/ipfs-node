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
# ipfs-node
