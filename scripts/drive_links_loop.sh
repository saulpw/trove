#!/bin/bash
# usage: scripts/drive_links_loop.sh  (started by .meta/cbox-init.sh)
cd "$(dirname "$0")/.."
s=${HOME}/.cache/trove
mkdir -p "$s"
exec 9>"$s/drive-links.lock"
flock -n 9 || exit 0
while true; do
  if [ -f .meta/secrets/drive-follow-link ]; then
    o=$(make -s drive-links DRIVE_STATE="$s/drive-links-listing" 2>&1 | grep -vE '^(No changes to commit|Already up to date\.)$')
    if [ "$(git -C .links rev-list --count origin/links..HEAD 2>/dev/null)" != 0 ]; then
      o="$o$(make -s deploy-links 2>&1)"
    fi
    [ -z "$o" ] || printf '%s %s\n' "$(date -Is)" "$o" >> "$s/drive-links.log"
  fi
  sleep 600 9>&-
done
