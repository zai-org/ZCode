#!/usr/bin/env bash

set -euo pipefail

if [[ "${ZCODE_MACOS_STAPLER_DISABLE_QUIC:-}" == "1" ]]; then
  # 打包机到 CloudKit 的 QUIC 握手会超时。只限制 stapler 的 UDP/443，让系统协商 TCP。
  stapler_path="$(xcrun --find stapler)"
  exec sandbox-exec -p '(version 1) (allow default) (deny network-outbound (remote udp "*:443"))' \
    "$stapler_path" "$@"
fi

exec xcrun stapler "$@"
