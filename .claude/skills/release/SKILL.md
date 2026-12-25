---
name: release
description:
  Steps to publish a version of this repository. Use when asked to prepare or
  publish a release.
---

# Release a version

1. In one pull request: the version in `package.json` and a dated section in
   `CHANGELOG.md`.
2. Merge it as described in `CLAUDE.md`, then wait for the CI run on `main`. Its
   Docker job publishes the image.
3. Check that the version is not published yet:
   `gh api repos/{owner}/{repo}/releases --jq '.[].tag_name'`
4. Publish the release from the merge commit. GitHub creates the tag:
   `gh api repos/{owner}/{repo}/releases -f tag_name=vX.Y.Z -f target_commitish=<sha> -f name=vX.Y.Z -F body=@notes.md`
5. Read it back: tag, commit and "latest".

Release notes tell users what changes for them and what to do. They hold nothing
about anyone's private servers.
