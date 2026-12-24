#!/bin/bash
# Checks only what changed since the base branch: types, lint, format and the related tests.
# Usage: scripts/check-changed.sh [base]   (default: origin/main)
set -euo pipefail
cd "$(dirname "$0")/.."
y() { node .yarn/releases/yarn-stable-temp.cjs "$@"; }

base=$(git merge-base "${1:-origin/main}" HEAD)
mapfile -t files < <(
  { git diff --name-only --diff-filter=ACMR "$base"; git ls-files --others --exclude-standard; } | sort -u
)
deleted=$(git diff --name-only --diff-filter=D "$base")
if [ ${#files[@]} -eq 0 ] && [ -z "$deleted" ]; then
  echo "Nothing changed since $base."
  exit 0
fi

sources=()
full=false
# A deleted file has no related tests to select, so run them all.
[ -z "$deleted" ] || full=true
for f in "${files[@]}"; do
  case $f in
    src/*.ts) sources+=("$f") ;;
    package.json | yarn.lock | vitest.config.ts | tsconfig*.json | test/setup.ts) full=true ;;
  esac
done

y type-check
[ ${#sources[@]} -eq 0 ] || y eslint "${sources[@]}"
[ ${#files[@]} -eq 0 ] || y prettier --check --ignore-unknown "${files[@]}"
if $full; then
  y test
else
  y vitest run --changed "$base" --passWithNoTests
fi
