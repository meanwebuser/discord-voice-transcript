#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
#
# Redirect Discord bot (UID 996) traffic through xray transparent proxy.
#   TCP:  iptables REDIRECT in nat OUTPUT → xray dokodemo-door :1082
#         (followRedirect reads original dest from SO_ORIGINAL_DST / conntrack)
#         Excludes local destinations (Redis, PostgreSQL, Whisper).
#   UDP:  iptables MARK in mangle OUTPUT + REDIRECT in nat OUTPUT → xray :1082
#         (followRedirect reads original dest from conntrack for UDP)
#         Excludes DNS (port 53) and local destinations.
#   out:  xray in-doko-transparent → configured upstream proxy
#
ACTION="${1:-up}"
UID_NUM="${DISCORD_TUN_UID:-996}"
TPROXY_PORT="${DISCORD_TPROXY_PORT:-1082}"
COMMENT="discord-xray-tproxy"
log() { echo "[$(date -Is)] $*"; }
cleanup() {
  while iptables -t nat -D OUTPUT -p tcp -m owner --uid-owner "$UID_NUM" -m addrtype ! --dst-type LOCAL -m comment --comment "$COMMENT-tcp" -j REDIRECT --to-port "$TPROXY_PORT" 2>/dev/null; do :; done
  while iptables -t nat -D OUTPUT -p udp -m mark --mark 1 -m comment --comment "$COMMENT-udp" -j REDIRECT --to-port "$TPROXY_PORT" 2>/dev/null; do :; done
  while iptables -t mangle -D OUTPUT -p udp -m owner --uid-owner "$UID_NUM" ! --dport 53 -m addrtype ! --dst-type LOCAL -m comment --comment "$COMMENT-udp-mark" -j MARK --set-mark 1 2>/dev/null; do :; done
}
case "$ACTION" in
  up)
    cleanup
    # TCP: owner match → REDIRECT (excludes LOCAL by address type)
    iptables -t nat -A OUTPUT -p tcp -m owner --uid-owner "$UID_NUM" -m addrtype ! --dst-type LOCAL -m comment --comment "$COMMENT-tcp" -j REDIRECT --to-port "$TPROXY_PORT"
    # UDP: owner match → MARK (step 1) / mark match → REDIRECT (step 2)
    iptables -t mangle -A OUTPUT -p udp -m owner --uid-owner "$UID_NUM" ! --dport 53 -m addrtype ! --dst-type LOCAL -m comment --comment "$COMMENT-udp-mark" -j MARK --set-mark 1
    iptables -t nat -A OUTPUT -p udp -m mark --mark 1 -m comment --comment "$COMMENT-udp" -j REDIRECT --to-port "$TPROXY_PORT"
    log "tproxy up: uid=$UID_NUM tcp=REDIRECT:$TPROXY_PORT udp=MARK→REDIRECT:$TPROXY_PORT (excl LOCAL+DNS)"
    ;;
  down)
    cleanup
    log "tproxy down: uid=$UID_NUM"
    ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 2
    ;;
esac
