#!/usr/bin/env bash
# Says whether a release has anything new to publish: home-assistant/ differs
# from the last version published, whose tag is one of Upkeep's own. Writes
# `publish` and `previous`, that last version, as step outputs.
#
# A release that's already published, or older than the last one that was, has
# nothing new, so running a job again is safe.
#
# Usage: changed.sh <tag> <published repository>
set -euo pipefail

tag="${1:?Usage: changed.sh <tag> <published repository>}"
repository="${2:?Usage: changed.sh <tag> <published repository>}"
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"

previous="$(gh release list --repo "$repository" --exclude-drafts --limit 1 \
  --json tagName --jq '.[0].tagName // ""')"

publish=true
if [[ -z "$previous" ]]; then
  echo "Nothing is published yet, so $tag is the first."
elif ! git rev-parse --quiet --verify "refs/tags/$previous" >/dev/null; then
  echo "::error::$repository's last release, $previous, isn't a tag here"
  exit 1
elif git merge-base --is-ancestor "$tag" "$previous"; then
  echo "$previous is published, which has everything in $tag."
  publish=false
elif git diff --quiet "$previous" "$tag" -- home-assistant; then
  echo "home-assistant/ hasn't changed since $previous."
  publish=false
else
  echo "home-assistant/ has changed since $previous."
fi

{
  echo "publish=$publish"
  echo "previous=$previous"
} >>"${GITHUB_OUTPUT:-/dev/stdout}"
