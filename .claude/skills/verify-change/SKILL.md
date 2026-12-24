---
name: verify-change
description:
  Which checks to run before a commit, before a pull request and before a merge
  in this repository. Use after any change to code, tests, configuration or the
  Docker image.
---

# Verify a change

Run Yarn as `node .yarn/releases/yarn-stable-temp.cjs <script>`, called `y`
below. A global Yarn 1.x refuses this project.

| When                                   | Run                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------------------- |
| While working, and before every commit | `y check:changed`                                                                       |
| Before opening a pull request          | `y type-check`, `y lint`, `y format:check`, `y test`, `y build`                         |
| HTTP server, sign-in or transport      | also `bash scripts/e2e-local.sh`                                                        |
| Anything about a Node.js version       | `y test` with `/opt/node24/bin` or `/opt/node26/bin` first on `PATH`; CI runs all three |
| `docker/` or runtime dependencies      | nothing extra here: CI builds the image on every pull request                           |

- `y lint` prints several hundred existing warnings. Zero errors is a pass; do
  not add warnings.
- A new test must fail without the change it covers. Check that once.
- When a test fails now and then, find the cause. Do not skip it or just rerun
  it.
- Do not commit `.yarn/install-state.gz`.
