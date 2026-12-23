#!/usr/bin/env bash
# Upload a tested build from the repository root. Both deploy paths use this order.
set -euo pipefail
root=/var/www/unbarpdf

# The live index still names the old module folders during the upload. A tab
# that already loaded it may also start a worker later. Protect just the folders
# named by that index for one more release. Older versions expire via --delete.
live=$(ssh unbarpdf "if [ -f $root/index.html ]; then cat $root/index.html; fi")
keep=()
while IFS= read -r folder; do
  keep+=("--filter=protect /${folder}")
done < <(grep -oE 'generated/[a-zA-Z0-9_-]+-[0-9a-f]{8}/' <<< "$live" | sort -u)

# Compare by content so unchanged files keep their validators. Publish the
# new index only after every file it can request is in place.
rsync -rcz --delete --chmod=D755,F644 --exclude=/index.html "${keep[@]}" web/ "unbarpdf:$root/"
rsync -cz --chmod=F644 web/index.html "unbarpdf:$root/index.html"
