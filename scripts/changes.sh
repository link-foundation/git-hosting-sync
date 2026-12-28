#!/usr/bin/env bash
set -euo pipefail

full=true
code=true
workflow=true
base=""
if [[ $GITHUB_EVENT_NAME == pull_request ]]; then
  base=$(git rev-parse --verify "refs/remotes/origin/$BASE_BRANCH^{commit}")
  if ! git merge-base --is-ancestor "$base" HEAD; then
    echo "::error::Merge the latest base branch and rerun checks"
    exit 1
  fi
  if [[ $ACTION == synchronize ]]; then full=false; fi
elif [[ $GITHUB_EVENT_NAME == push ]]; then
  # A rerun may see a green HEAD or even a newer commit. Never narrow the push.
  head=$(git rev-parse HEAD)
  if [[ $BEFORE =~ ^[a-f0-9]{40}$ ]] && git merge-base --is-ancestor "$BEFORE" HEAD; then
    if greens=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/test.yml/runs?branch=main&event=push&status=success&per_page=100" --jq '.workflow_runs[].head_sha'); then
      for sha in $greens; do
        if [[ $sha =~ ^[a-f0-9]{40}$ && $sha != "$head" ]] && git merge-base --is-ancestor "$sha" "$BEFORE"; then
          base=$sha
          break
        fi
      done
    else
      echo "::warning::Green run history unavailable. Running all checks."
    fi
  fi
  if [[ -z $base ]]; then echo "::notice::No verified green ancestor. Running all checks."; fi
fi
# Only skip a regular empty marker or the PR generator's single line.
placeholder() {
  local rev mode size text
  local marker='^# \.gitkeep file auto-generated at [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z for PR creation at branch [a-zA-Z0-9._/-]+ for issue https://github.com/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+/issues/[0-9]+$'
  for rev in "$base" HEAD; do
    mode=$(git ls-tree "$rev" -- .gitkeep) || return 1
    [[ -n $mode ]] || continue
    [[ $mode == '100644 blob '* ]] || return 1
    size=$(git cat-file -s "$rev:.gitkeep") || return 1
    (( size == 0 )) && continue
    (( size <= 1024 )) || return 1
    text=$(git cat-file blob "$rev:.gitkeep") || return 1
    [[ $text =~ $marker ]] || return 1
    (( size <= ${#text} + 1 )) || return 1
  done
}

if [[ -n $base ]]; then
  files=$(mktemp)
  trap 'rm -f "$files"' EXIT
  git diff --no-renames --name-only -z "$base" HEAD -- > "$files"
  workflow=false
  if [[ $GITHUB_EVENT_NAME == pull_request ]]; then code=false; fi
  while IFS= read -r -d '' path; do
    case "$path" in
      .github/*|.githooks/*|js/src/scripts/*|scripts/*|*.sh) workflow=true; code=true ;;
      .gitkeep) placeholder || code=true ;;
      *.md|dev/log/*.json|dev/log/*.txt|dev/log/*.log.gz) ;;
      *) code=true ;;
    esac
  done < "$files"
fi
if [[ $code == false ]]; then
  echo "::notice::Documentation or evidence only. Skipping runtime tests."
elif [[ $full == false ]]; then
  echo "::notice::Commit checks only. Mark ready to run full integration tests."
fi
if [[ $workflow == false ]]; then echo "::notice::Workflow and shell inputs unchanged"; fi
if [[ ${CI_VERBOSE:-} == 1 ]]; then
  printf 'event=%s base=%s code=%s workflow=%s full=%s\n' "$GITHUB_EVENT_NAME" "$base" "$code" "$workflow" "$full"
fi
{
  echo "base=$base"
  echo "code=$code"
  echo "workflow=$workflow"
  echo "full=$full"
} >> "$GITHUB_OUTPUT"
