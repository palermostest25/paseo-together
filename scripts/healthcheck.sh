#!/usr/bin/env bash
# Exit 0 if the gateway answers; prints no private data.
set -euo pipefail
PORT="${1:-18080}"
curl -fsS --max-time 5 "http://127.0.0.1:$PORT/_pt/readyz" >/dev/null && echo "gateway: ok" || { echo "gateway: DOWN"; exit 1; }
systemctl is-active --quiet paseo-together-gateway && echo "service: active" || { echo "service: inactive"; exit 1; }
systemctl list-units --no-legend 'paseo-together-backend@*' | awk '{print $1, $3}'
