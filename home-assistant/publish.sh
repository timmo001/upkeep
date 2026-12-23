#!/usr/bin/env bash
# Copies the Home Assistant integration into a checkout of
# timmo001/ha-integration-upkeep for a release: the integration, with the
# release's version and its upkeep-connector, hacs.json, the README, the
# validation workflow and the licence, and nothing else. The code keeps
# 0.0.0, as the release's tag is the version.
#
# Usage: publish.sh <version> <publish checkout>
set -euo pipefail

version="${1:?Usage: publish.sh <version> <publish checkout>}"
publish="${2:?Usage: publish.sh <version> <publish checkout>}"
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
source="$root/home-assistant/integration"
integration=custom_components/upkeep
workflow=.github/workflows/validate.yml

fail() {
  echo "::error::$*"
  exit 1
}

[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] ||
  fail "'$version' isn't a version such as 1.2.3, with no v"
[[ -d "$publish/.git" ]] || fail "$publish isn't a Git checkout"
[[ -f "$source/$integration/manifest.json" ]] || fail "No integration in $source"

for file in hacs.json README.md "$workflow"; do
  [[ -f "$source/$file" && ! -L "$source/$file" ]] ||
    fail "$source/$file is missing or not a regular file"
done
[[ -z "$(find "$source/$integration" -type l -print -quit)" ]] ||
  fail "$source/$integration has a symlink in it, which would be copied as one"

# Everything but its history goes, so a file removed here goes there too
find "$publish" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf -- {} +

mkdir -p "$publish/custom_components" "$publish/.github/workflows"
cp -R -- "$source/$integration" "$publish/$integration"
cp -- "$source/hacs.json" "$source/README.md" "$publish/"
cp -- "$source/$workflow" "$publish/$workflow"
cp -- "$root/LICENSE" "$publish/LICENSE"
find "$publish/$integration" -name __pycache__ -type d -prune -exec rm -rf -- {} +

manifest="$publish/$integration/manifest.json"
jq --arg version "$version" \
  '.version = $version | .requirements = ["upkeep-connector==\($version)"]' \
  "$manifest" >"$manifest.new"
mv -- "$manifest.new" "$manifest"

[[ "$(jq -r .version "$manifest")" == "$version" ]] ||
  fail "Couldn't set the version in $manifest"

echo "Copied the integration at $version to $publish"
