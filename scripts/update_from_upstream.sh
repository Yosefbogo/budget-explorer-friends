#!/usr/bin/env bash
# Brings this copy up to date with the released ("stable") version of Budget Explorer.
# Run by .github/workflows/update.yml. Keeps this copy's own wrangler.toml (the Deploy
# button wrote your database and storage IDs into it) and its .github/workflows folder
# (GitHub doesn't let an automatic job change those). Your data lives in Cloudflare and
# is never touched by this.
set -euo pipefail

UPSTREAM="${UPSTREAM:-Yosefbogo/budget-explorer-friends}"
BRANCH="${UPSTREAM_BRANCH:-stable}"
SOURCE="${UPSTREAM_TARBALL:-https://codeload.github.com/$UPSTREAM/tar.gz/refs/heads/$BRANCH}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/new"
if [[ "$SOURCE" == http* ]]; then
  curl -fsSL "$SOURCE" -o "$work/new.tgz"
else
  cp "$SOURCE" "$work/new.tgz"
fi
tar -xzf "$work/new.tgz" -C "$work/new" --strip-components=1

# Refuse anything that doesn't look like Budget Explorer, so a bad download can't wipe the copy.
for f in package.json worker/entry.js cf/build.py migrations; do
  if [[ ! -e "$work/new/$f" ]]; then
    echo "The download is missing $f. Nothing was changed." >&2
    exit 1
  fi
done

# Remove the files this copy tracks (except its own settings), then lay the new version
# down. Files the new version no longer has go away; your own settings stay.
keep='^(wrangler\.toml|\.github/workflows/)'
git ls-files -z | { grep -zvE "$keep" || true; } | xargs -0 -r rm -f --
(cd "$work/new" && tar --exclude='./wrangler.toml' --exclude='./.github/workflows' -cf - .) | tar -xf -
# Clear out folders left empty by removed files.
find . -path ./.git -prune -o -type d -empty -print | grep -v '^\.$' | xargs -r rmdir -p 2>/dev/null || true
