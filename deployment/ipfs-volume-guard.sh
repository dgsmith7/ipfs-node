#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 MOUNTPOINT DEVICE" >&2
  exit 2
fi

mount_path=$1
expected_device=$2

if ! mountpoint -q -- "$mount_path"; then
  echo "IPFS volume guard: $mount_path is not a mount point" >&2
  exit 1
fi

if ! source_device=$(findmnt -rn --mountpoint "$mount_path" -o SOURCE); then
  echo "IPFS volume guard: cannot determine the source of $mount_path" >&2
  exit 1
fi

if [ ! -e "$expected_device" ] || [ ! -e "$source_device" ]; then
  echo "IPFS volume guard: expected or mounted device does not exist" >&2
  exit 1
fi

if ! expected_resolved=$(readlink -f -- "$expected_device") ||
   ! source_resolved=$(readlink -f -- "$source_device") ||
   [ "$expected_resolved" != "$source_resolved" ]; then
  echo "IPFS volume guard: $mount_path is not mounted from $expected_device" >&2
  exit 1
fi
