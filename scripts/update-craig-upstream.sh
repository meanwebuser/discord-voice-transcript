#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
UPSTREAM_URL=${CRAIG_UPSTREAM_URL:-https://github.com/CraigChat/craig.git}
UPSTREAM_REF=${CRAIG_UPSTREAM_REF:-master}
DEST="$ROOT/craig-selfhost"
CUSTOM="$ROOT/craig-custom"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

git clone --quiet --depth 1 --branch "$UPSTREAM_REF" "$UPSTREAM_URL" "$TMP/upstream"
UPSTREAM_COMMIT=$(git -C "$TMP/upstream" rev-parse HEAD)

# Copy only files tracked by upstream. Local runtime data, generated dist,
# deployment config, and project overlays are intentionally not deleted.
while IFS= read -r -d '' rel; do
  case "$rel" in
    apps/bot/config/_default.js) continue ;;
    apps/bot/package.json) continue ;;
    config/default.js) continue ;;
    .env.example) continue ;;
  esac
  # git ls-files may include gitlinks (submodules), which are directories in
  # the checkout rather than regular files. Their contents are managed by the
  # parent repository's .gitmodules and are intentionally skipped here.
  [ -f "$TMP/upstream/$rel" ] || [ -L "$TMP/upstream/$rel" ] || continue
  install -D -m "$(stat -c '%a' "$TMP/upstream/$rel")" "$TMP/upstream/$rel" "$DEST/$rel"
done < <(git -C "$TMP/upstream" ls-files -z)

# Restore project-owned source additions.
cp -a "$CUSTOM/source-overlay/." "$DEST/"

# Apply small, reviewable modifications to upstream-owned source. A failed
# patch stops the update and forces an explicit conflict resolution.
for patch_file in "$CUSTOM"/patches/*.patch; do
  [ -e "$patch_file" ] || continue
  patch --batch --forward -d "$DEST" -p1 < "$patch_file"
done

# Keep custom build/test hooks without replacing the whole upstream package.
python3 - "$TMP/upstream/apps/bot/package.json" "$DEST/apps/bot/package.json" <<'PY'
import json, sys
src, dst = sys.argv[1:]
data = json.load(open(src))
scripts = data.setdefault('scripts', {})
scripts['build'] = 'rimraf dist && tsc && node scripts/apply-runtime-overrides.js'
scripts['test'] = 'node --test test/*.test.js'
scripts['sync'] = 'node scripts/sync-discord-commands.js'
scripts['sync:dev'] = 'node scripts/sync-discord-commands.js'
data.setdefault('dependencies', {})['undici'] = '^5.29.0'
data.setdefault('dependencies', {})['https-proxy-agent'] = '^5.0.0'
with open(dst, 'w') as f:
    json.dump(data, f, indent=2)
    f.write('\n')
PY

printf '%s\n' "$UPSTREAM_COMMIT" > "$DEST/.upstream-commit"
printf 'Craig upstream synchronized to %s (%s)\n' "$UPSTREAM_COMMIT" "$UPSTREAM_REF"
