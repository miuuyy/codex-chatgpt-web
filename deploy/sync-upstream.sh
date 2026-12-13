#!/usr/bin/env bash
set -euo pipefail

upstream="${UPSTREAM_URL:-https://github.com/miuuyy/codex-chatgpt-web.git}"
base="${BASE:-main}"
branch="${SYNC_BRANCH:-sync/upstream}"
upstream_ref=refs/remotes/fork-sync/upstream
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"

git check-ref-format --branch "$base" >/dev/null
git check-ref-format --branch "$branch" >/dev/null
[ "$base" != "$branch" ] || { echo "Refusing to update the default branch"; exit 1; }
git fetch --no-tags origin "refs/heads/$base:refs/remotes/origin/$base"
git fetch --no-tags "$upstream" "+refs/heads/main:$upstream_ref"
if git merge-base --is-ancestor "$upstream_ref" "origin/$base"; then
  echo "Upstream is already included." >> "$summary"
  exit 0
fi

# GitHub's default token may not be allowed to push changes to workflow files.
# Flag these for a manual merge instead of asking for broader standing credentials.
if ! git diff --quiet "origin/$base...$upstream_ref" -- .github/workflows; then
  echo "Upstream changed GitHub workflows. Review and merge upstream/main manually." >> "$summary"
  exit 1
fi

git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git switch -C "$branch" "origin/$base"
if ! git merge --no-ff --no-edit "$upstream_ref"; then
  git merge --abort || true
  echo "Upstream merge conflicts with fork changes. Reproduce locally with git merge upstream/main." >> "$summary"
  exit 1
fi

# This automation owns only sync/upstream. Guard the old value so other changes
# cannot be overwritten concurrently. A preexisting non-bot branch is not adopted.
old="$(git ls-remote --heads origin "refs/heads/$branch" | cut -f1)"
if [ -n "$old" ]; then
  git fetch --no-tags origin "refs/heads/$branch:refs/remotes/origin/$branch"
  author="$(git log -1 --format=%ae "refs/remotes/origin/$branch")"
  if [ "$author" != '41898282+github-actions[bot]@users.noreply.github.com' ]; then
    echo "Sync branch is not owned by the workflow. Use a separate name for manual work." >> "$summary"
    exit 1
  fi
fi
if [ -z "$old" ] || [ "$(git show -s --format=%P "$old")" != "$(git show -s --format=%P HEAD)" ] \
  || [ "$(git rev-parse "$old^{tree}")" != "$(git rev-parse "HEAD^{tree}")" ]; then
  git push --force-with-lease="refs/heads/$branch:$old" origin "HEAD:refs/heads/$branch"
fi
if gh pr list --head "$branch" --base "$base" --state open --json number --jq '.[0].number // empty' | grep -q .; then
  echo "Refreshed the existing upstream review PR." >> "$summary"
else
  gh pr create --base "$base" --head "$branch" \
    --title 'Sync upstream codex-chatgpt-web' \
    --body 'Review the upstream merge and run CI before merging. This workflow does not deploy the Unraid container.' >> "$summary"
fi
