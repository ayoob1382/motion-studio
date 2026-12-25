#!/usr/bin/env bash
set -euo pipefail

echo "=== FUSE environment preflight ==="
echo "kernel: $(uname -sr)"
echo "uid: $(id)"
echo "mount namespace: $(readlink /proc/self/ns/mnt || true)"
echo "user namespaces max: $(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo unavailable)"

if [[ -e /dev/fuse ]]; then
  ls -l /dev/fuse
  stat -c 'device=%F mode=%a uid=%u gid=%g major_minor=%t:%T' /dev/fuse
  [[ -r /dev/fuse ]] && echo "device_read=PASS" || echo "device_read=FAIL"
  [[ -w /dev/fuse ]] && echo "device_write=PASS" || echo "device_write=FAIL"
else
  echo "device_present=FAIL"
fi

if command -v fusermount3 >/dev/null 2>&1; then
  fusermount3 --version
  command -v fusermount3
else
  echo "fusermount3=missing"
fi

if command -v mount.fuse3 >/dev/null 2>&1; then
  command -v mount.fuse3
else
  echo "mount.fuse3=missing"
fi

if [[ -r /sys/module/fuse/parameters/userns_mounts ]]; then
  printf 'userns_mounts='
  cat /sys/module/fuse/parameters/userns_mounts
fi

if [[ -r /sys/module/fuse/parameters/max_user_bgreq ]]; then
  printf 'max_user_bgreq='
  cat /sys/module/fuse/parameters/max_user_bgreq
fi

if command -v aa-status >/dev/null 2>&1; then
  sudo aa-status || true
else
  echo "apparmor_status=unavailable"
fi

echo "--- user namespace probe ---"
if unshare -Ur true 2>/tmp/fuse-unshare.err; then
  echo "unshare_user_namespace=PASS"
else
  echo "unshare_user_namespace=FAIL"
  cat /tmp/fuse-unshare.err
fi

echo "--- mount capability probe ---"
mkdir -p /tmp/fuse-preflight-mount
if mount -t tmpfs -o size=1m tmpfs /tmp/fuse-preflight-mount 2>/tmp/fuse-mount.err; then
  echo "mount_tmpfs=PASS"
  umount /tmp/fuse-preflight-mount
else
  echo "mount_tmpfs=FAIL"
  cat /tmp/fuse-mount.err
fi

echo "=== End FUSE preflight ==="
