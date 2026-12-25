#!/bin/sh
set -eu

ipfs config --json Gateway.NoFetch true
ipfs config --json Datastore.StorageMax '"10GB"'
ipfs config --json Addresses.API '"/ip4/0.0.0.0/tcp/5001"'
ipfs config --json Addresses.Gateway '"/ip4/0.0.0.0/tcp/8080"'
