#!/bin/bash
# Reconcile configured group aliases under the same host lock as mailbox writes.
set -euo pipefail
exec sudo -- /usr/local/sbin/owtranet-provision-mailbox --sync "${DB_NAME:-owtranet}"
