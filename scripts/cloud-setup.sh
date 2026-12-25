#!/bin/bash
# Installs the dependencies in a Claude Code cloud session. Does nothing anywhere else.
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
cd "$(dirname "$0")/.." || exit 1

# The install rewrites this tracked file; keep it out of commits.
git update-index --skip-worktree .yarn/install-state.gz

stamp=node_modules/.cloud-setup.sha256
if ! sha256sum --check --status "$stamp" 2>/dev/null; then
  rm -f "$stamp"
  # The Yarn in the repository, because the global one is 1.x and refuses this project.
  node .yarn/releases/yarn-stable-temp.cjs install --immutable || exit 1
  sha256sum package.json yarn.lock scripts/cloud-setup.sh > "$stamp"
fi
