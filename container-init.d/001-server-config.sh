#!/bin/sh
set -eu

case "${KUBO_RPC_TOKEN:-}" in
  *[!A-Za-z0-9_-]*|'') echo "KUBO_RPC_TOKEN must be a 43-character base64url secret" >&2; exit 1 ;;
esac
if [ "${#KUBO_RPC_TOKEN}" -ne 43 ]; then
  echo "KUBO_RPC_TOKEN must be a 43-character base64url secret" >&2
  exit 1
fi

ipfs config --json Gateway.NoFetch true
ipfs config --json Datastore.StorageMax '"10GB"'
ipfs config --json Addresses.API '"/ip4/0.0.0.0/tcp/5001"'
ipfs config --json Addresses.Gateway '"/ip4/0.0.0.0/tcp/8080"'
ipfs config --json API.Authorizations "{\"pinning-service\":{\"AuthSecret\":\"bearer:$KUBO_RPC_TOKEN\",\"AllowedPaths\":[\"/api/v0/id\",\"/api/v0/add\",\"/api/v0/cid/base32\",\"/api/v0/cid/format\",\"/api/v0/dag/stat\",\"/api/v0/block/stat\",\"/api/v0/pin/add\",\"/api/v0/pin/rm\",\"/api/v0/pin/ls\",\"/api/v0/repo/stat\",\"/api/v0/swarm/peers\",\"/api/v0/stats/bw\",\"/api/v0/diag/healthy\"]}}"
