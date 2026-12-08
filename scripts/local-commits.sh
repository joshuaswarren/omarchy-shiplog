#!/usr/bin/env bash
# Enumerate git repos one level under each directory and list commits authored
# by the repo's own configured identity since the given epoch.
# Usage: local-commits.sh <sinceEpochSeconds> <dir...>
# Output: one line per commit, tab-separated: sha, epoch, subject, repo path.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: local-commits.sh <sinceEpochSeconds> <dir...>" >&2
  exit 1
fi

# GitHub search replaces the pushed commits only when the search is on: the
# caller passes --github-mirror when GitHub counting is enabled, and the
# origin/HEAD exclusion below applies then. A local-only source (or a
# non-GitHub origin) must keep every local commit — nothing else counts them
# (Codex P2 on #9). Pass the mirror flag BEFORE the since epoch.
github_mirror=0
if [ "${1:-}" = "--github-mirror" ]; then
  github_mirror=1
  shift
fi

since="$1"
shift

# git's approxidate reads "@<n>" as "n seconds ago", not epoch n, so a raw
# epoch silently walks a moving cutoff; pass a UTC ISO stamp instead. GNU date
# takes -d @epoch, BSD date takes -r epoch.
since_iso="$(date -u -d "@$since" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null ||
  date -u -r "$since" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || true)"
[ -n "$since_iso" ] || since_iso="$since"

for dir in "$@"; do
  [ -d "$dir" ] || continue
  for child in "$dir"/*; do
    [ -e "$child/.git" ] || continue
    # Repos without a configured identity have no "own commits" to report.
    email="$(git -C "$child" config user.email 2>/dev/null || true)"
    [ -n "$email" ] || continue
    # GitHub's commit search indexes only the default branch, so when the
    # GitHub source is counting, commits reachable from origin/HEAD are already
    # in total_count; report exactly the delta GitHub cannot count. The
    # exclusion applies only to GitHub remotes — a non-GitHub origin has no
    # search to replace it (Codex P2 on #9) — and never without the mirror flag.
    exclude=()
    if [ "$github_mirror" = 1 ]; then
      remote_url="$(git -C "$child" config --get remote.origin.url 2>/dev/null || true)"
      case "$remote_url" in
        *github.com*)
          if git -C "$child" rev-parse -q --verify origin/HEAD >/dev/null 2>&1; then
            exclude=(--not origin/HEAD)
          fi
          ;;
      esac
    fi
    # A broken or unreadable repo must never fail the whole scan.
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      printf '%s\t%s\n' "$line" "$(cd "$child" && pwd)"
    done < <(git -C "$child" log --all "${exclude[@]}" --no-merges --since="$since_iso" \
      --author="$email" --max-count=500 --pretty=tformat:'%H%x09%ct%x09%s' 2>/dev/null || true)
  done
done
