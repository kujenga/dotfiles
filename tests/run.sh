#!/usr/bin/env bash
# Run all dotfiles test suites (used locally and by GitHub Actions).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

node_tests=()
while IFS= read -r f; do
  node_tests+=("$f")
done < <(find tests -type f -name '*.test.mjs' | sort)

shell_tests=()
while IFS= read -r f; do
  shell_tests+=("$f")
done < <(find tests -type f -name '*.test.sh' | sort)

if (( ${#node_tests[@]} > 0 )); then
  echo "==> Running Node tests (${#node_tests[@]} file(s))"
  node --test "${node_tests[@]}"
fi

if (( ${#shell_tests[@]} > 0 )); then
  echo "==> Running shell tests (${#shell_tests[@]} file(s))"
  for t in "${shell_tests[@]}"; do
    echo "-> $t"
    bash "$t"
  done
fi
