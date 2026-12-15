#!/bin/sh
# Deploys on the server. It's the forced command of each GitHub Actions deploy key (README,
# "Deploys"), which sends the target as its SSH command:
#
#   ssh ubuntu@<ip> kosh      # new gurmukhi-kosh image (and its database config)
#   ssh ubuntu@<ip> search    # new gurmukhi-search image
#   ssh ubuntu@<ip> kosh-db   # gurmukhi-kosh's database config only (a push with no app change)
#   ssh ubuntu@<ip> infra     # this repo's config only
#   ssh ubuntu@<ip> thitivar < site.tgz   # a static site's new build (README, "Static sites")
#
# Every target but a static site updates this checkout to main first, so a site or compose change is
# live with any deploy, then brings the stack up, waiting for health checks, and reloads Caddy in place.
set -eu
target=${SSH_ORIGINAL_COMMAND:-${1:-}}
case "$target" in
  kosh | search | kosh-db | infra | thitivar) ;;
  *)
    echo "usage: deploy.sh kosh|search|kosh-db|infra|thitivar" >&2
    exit 2
    ;;
esac
echo "deploy $target"
[ -z "${DEPLOY_DRY_RUN:-}" ] || exit 0

# A static site: a gzipped tarball on stdin, with index.html at its top, unpacked into a new release
# folder; then `current` is swapped to it in one rename, so a visitor never sees half a site. Caddy
# serves <site>/current (sites/<name>.caddy), so nothing restarts. The three newest releases stay.
if [ "$target" = thitivar ]; then
  site=${SITES_DIR:-/opt/sites}/$target
  id=$(date -u +%Y%m%dT%H%M%S%NZ) # sorts by time, even for two deploys in one second
  new=$site/releases/$id
  mkdir -p "$site/releases"
  mkdir "$new"
  # At most 50 MB. GNU tar refuses members with `..` or a leading `/` on its own.
  if ! head -c 52428800 | tar -xzf - -C "$new" --no-same-owner --no-same-permissions || [ ! -f "$new/index.html" ]; then
    rm -rf "$new"
    echo "deploy $target: not a gzip tarball with index.html at its top; the live site is unchanged" >&2
    exit 1
  fi
  chmod -R a+rX "$new"
  rm -f "$site/current.new"
  ln -s "releases/$id" "$site/current.new" # relative, so it resolves inside the gateway too
  mv -T "$site/current.new" "$site/current"
  find "$site/releases" -mindepth 1 -maxdepth 1 -type d | sort -r | tail -n +4 | while read -r old; do
    rm -rf "$old"
  done
  echo "live: $target $id"
  exit 0
fi

here=$(cd "$(dirname "$0")/.." && pwd)
kosh_dir=${KOSH_DIR:-/opt/kosh}
compose=${COMPOSE_SH:-"$here/scripts/compose.sh"}

update() {
  git -C "$1" fetch -q origin main
  git -C "$1" checkout -q -B main origin/main
}

update "$here"

# kosh's database stack (Postgres + PostgREST) is its own Compose project in its own checkout.
# `up` there changes nothing unless its config did, so Postgres isn't restarted for an app deploy.
if [ "$target" = kosh ] || [ "$target" = kosh-db ]; then
  update "$kosh_dir"
  (cd "$kosh_dir/selfhost" && docker compose up -d --quiet-pull --wait)
fi
[ "$target" != kosh-db ] || exit 0

# An app deploy is bounded and reversible. The previous image is remembered before the pull; if `up`
# fails, hangs (gurmukhi-kosh#452: a recreate sat for 10 minutes) or leaves the app unhealthy, the
# old image is started again under a throwaway tag and the deploy fails, so the run is red but the
# site is up. `timeout` is the only bound on a stuck Docker call.
up_timeout=${UP_TIMEOUT:-180}
prev=
if [ "$target" = kosh ] || [ "$target" = search ]; then
  cid=$(sh "$compose" ps -q "$target" 2>/dev/null || true)
  [ -z "$cid" ] || prev=$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)
  timeout 120 sh "$compose" pull -q "$target"
fi
# The kosh app's scan images (compose.yml), made as ubuntu before Docker would make it as root.
mkdir -p "${KOSH_SCANS:-$kosh_dir/scans}"

if ! timeout "$up_timeout" sh "$compose" up -d --quiet-pull --wait; then
  echo "deploy: up failed or timed out after ${up_timeout}s" >&2
  if [ -n "$prev" ]; then
    repo=ghcr.io/thehimmat/gurmukhi-$target
    var=$(echo "$target" | tr '[:lower:]' '[:upper:]')_TAG
    docker tag "$prev" "$repo:rollback"
    echo "deploy: rolling $target back to $prev" >&2
    env "$var=rollback" timeout "$up_timeout" sh "$compose" up -d --quiet-pull --wait \
      || echo "deploy: rollback failed too, check the VM" >&2
  fi
  sh "$compose" ps --format '{{.Service}}: {{.Status}}' || true
  exit 1
fi
sh "$compose" exec -T gateway caddy reload --config /etc/caddy/Caddyfile
docker image prune -f >/dev/null
sh "$compose" ps --format '{{.Service}}: {{.Status}}'
