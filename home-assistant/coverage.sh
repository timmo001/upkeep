#!/usr/bin/env bash
# Fails unless every module in the last test run is over 95% covered, as Home
# Assistant's quality scale asks: a total can hide one that isn't. Run it from
# the project that was tested.
set -euo pipefail

uv run --frozen coverage json -q -o - | jq -r '
  [.files | to_entries[] | select(.value.summary.percent_covered <= 95)
    | "\(.key): \(.value.summary.percent_covered_display)%"]
  | if length > 0 then "Not over 95% covered:", .[], halt_error(1) else "Every module is over 95% covered" end
'
