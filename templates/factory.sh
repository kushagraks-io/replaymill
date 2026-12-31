#!/usr/bin/env bash
# The steps of the software factory. Each one runs in its own job of .github/workflows/factory.yml.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
out=$RUNNER_TEMP/factory   # passed between jobs
work=$RUNNER_TEMP/work     # the copy that agents and project code see
tmp=$RUNNER_TEMP/private
run_url=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID
issue=$(jq -r .issue.number "$GITHUB_EVENT_PATH")
mkdir -p "$out" "$work" "$tmp"

die() { echo "::error::$1"; exit 1; }

# Shows untrusted text in the log, without letting it give commands to the runner.
show() { sed -e 's/::/: :/g' -e 's/##\[/# #[/g'; }

# Agent text for GitHub, without notifying anyone it names.
quiet() { sed 's/@/@\xE2\x80\x8B/g'; }

# Git for the working copy. Its data stays in the checkout, where agents and project code cannot change it.
g() {
  GIT_INDEX_FILE=$tmp/index git -c core.hooksPath=/dev/null --git-dir="$repo/.git" --work-tree="$work" -C "$work" "$@"
}

working_copy() { g read-tree HEAD; g checkout-index -a -f -u; }

snapshot() { g add -A .; g write-tree; }

sandbox() { bash "$here/sandbox.sh" "$1" "$work"; }

prepare() {
  sandbox setup > "$tmp/setup.txt" 2>&1 || { tail -n 50 "$tmp/setup.txt" | show; die "The setup command failed."; }
}

request() { jq -r '.issue.title + "\n\n" + (.issue.body // "")' "$GITHUB_EVENT_PATH"; }

# Runs Claude Code on the prompt from standard input. Leaves its answer in $tmp/reply.json.
ask_claude() {
  [ -n "${ANTHROPIC_API_KEY:-}" ] || unset ANTHROPIC_API_KEY
  [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] || unset CLAUDE_CODE_OAUTH_TOKEN
  [ -n "${ANTHROPIC_API_KEY:-}${CLAUDE_CODE_OAUTH_TOKEN:-}" ] ||
    die "Add the secret ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN to this repository. See .github/factory/README.md."
  (cd "$work" && claude -p --output-format json --setting-sources "" --strict-mcp-config --no-session-persistence \
    --model "$FACTORY_MODEL" --max-budget-usd "$FACTORY_BUDGET_USD" "$@") > "$tmp/reply.json" || true
  if ! jq -e '.is_error == false' "$tmp/reply.json" > /dev/null 2>&1; then
    (jq -r '.result // .subtype' "$tmp/reply.json" 2> /dev/null || head -c 2000 "$tmp/reply.json") | show
    die "The agent did not finish. Its answer is above."
  fi
}

# Saves the agent's structured answer, if it has the fields that the filter $2 checks.
save_answer() {
  jq -e "(.structured_output // (.result | fromjson)) | select($2)" "$tmp/reply.json" > "$1" 2> /dev/null ||
    die "The agent gave no clear answer."
}

save_cost() { jq '.total_cost_usd // 0' "$tmp/reply.json" > "$out/$1/cost"; }

# Nobody should have to notice in a review that the factory changed its own rules.
refuse_protected() {
  if [ -n "$1" ]; then
    printf '%s\n' "$1" | show
    die "The change touches .github or .replaymill, which the factory may not edit."
  fi
}

plan() {
  mkdir -p "$out/plan"
  working_copy
  request > "$out/plan/request.md"
  { cat "$here/plan.md"; printf '\n<policy>\n'; cat "$here/policy.md"; printf '</policy>\n\n<request>\n'
    cat "$out/plan/request.md"; printf '</request>\n'; } |
    ask_claude --tools "Read,Glob,Grep" --json-schema '{"type":"object","properties":{"ready":{"type":"boolean"},"reason":{"type":"string"},"questions":{"type":"array","items":{"type":"string"}},"plan":{"type":"string"}},"required":["ready","reason","questions","plan"],"additionalProperties":false}'
  save_answer "$out/plan/plan.json" '(.ready | type) == "boolean" and (.plan | type) == "string" and (.questions | type) == "array"'
  save_cost plan
  echo "ready=$(jq .ready "$out/plan/plan.json")" >> "$GITHUB_OUTPUT"
}

ask() {
  jq -r '"The factory has not started on this issue.\n\n" + .reason + "\n\n" + ([.questions[] | "- " + .] | join("\n"))
    + "\n\nTo try again, edit the issue, then remove the label `factory` and add it back."' "$out/plan/plan.json" | quiet > "$tmp/comment.md"
  printf '\n**Cost:** $%s, as reported by Claude Code. [See the run](%s).\n' "$(jq '. * 100 | round / 100' "$out/plan/cost")" "$run_url" >> "$tmp/comment.md"
  gh issue comment "$issue" --repo "$GITHUB_REPOSITORY" --body-file "$tmp/comment.md"
}

build() {
  mkdir -p "$out/build"
  working_copy
  prepare
  # Leaves out files that setup created, such as installed dependencies.
  g ls-files --others --exclude-standard --directory --no-empty-directory -z |
    tr '\0' '\n' | sed -e 's/[][\\*?!# ]/\\&/g' -e 's/^/\//' >> "$repo/.git/info/exclude"
  before=$(snapshot)

  printf '#!/bin/sh\nexec bash "%s/sandbox.sh" test "%s"\n' "$here" "$work" > "$RUNNER_TEMP/run-tests"
  chmod 755 "$RUNNER_TEMP/run-tests"
  { cat "$out/plan/request.md"; printf '\nA planner suggested this. The request above comes first if they differ:\n\n'
    jq -r .plan "$out/plan/plan.json"; printf '\n'; cat "$here/build.md"
    printf 'To run the tests, use exactly this command: %s\n' "$RUNNER_TEMP/run-tests"; } |
    ask_claude --tools "Read,Edit,Write,Glob,Grep,Bash" --allowedTools "Bash($RUNNER_TEMP/run-tests)" --permission-mode acceptEdits
  save_cost build

  after=$(snapshot)
  [ "$before" != "$after" ] || { jq -r .result "$tmp/reply.json" | show; die "The agent changed nothing. Its answer is above."; }
  refuse_protected "$(g diff --no-renames --name-only "$before" "$after" -- .github .replaymill)"
  g diff --binary --no-ext-diff --no-textconv "$before" "$after" > "$out/build/change.patch"
}

check() {
  working_copy
  g apply --index --whitespace=nowarn "$out/build/change.patch"
  prepare
  if sandbox test > "$tmp/tests.txt" 2>&1; then result=0; else result=$?; fi
  tail -n 200 "$tmp/tests.txt" | show
  [ "$result" = 0 ] || die "The tests failed."
}

review() {
  mkdir -p "$out/review"
  [ "$(wc -c < "$out/build/change.patch")" -le 200000 ] || die "The change is too large to review."
  { cat "$here/review.md"; printf '\n<request>\n'; cat "$out/plan/request.md"; printf '</request>\n\n<change>\n'
    cat "$out/build/change.patch"; printf '</change>\n'; } |
    ask_claude --tools "" --json-schema '{"type":"object","properties":{"withinRequest":{"type":"boolean"},"wouldMerge":{"type":"boolean"},"notes":{"type":"string"}},"required":["withinRequest","wouldMerge","notes"],"additionalProperties":false}'
  save_answer "$out/review/review.json" '(.withinRequest | type) == "boolean" and (.wouldMerge | type) == "boolean"'
  save_cost review
}

publish() {
  cd "$repo"
  git apply --index --whitespace=nowarn "$out/build/change.patch"
  refuse_protected "$(git diff --cached --no-renames --name-only -- .github .replaymill)"
  branch=factory/issue-$issue-$GITHUB_RUN_ID-${GITHUB_RUN_ATTEMPT:-1}
  title=$(jq -r .issue.title "$GITHUB_EVENT_PATH")
  git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
    commit -q -m "$title" -m "Written by the software factory for #$issue."
  git push -q origin "HEAD:refs/heads/$branch"

  cost=$(cat "$out"/{plan,build,review}/cost | jq -s 'add * 100 | round / 100')
  { echo "Closes #$issue. Written by an AI agent, so please review it as you would any change."
    echo
    jq -r '"**AI review:** " + (if .withinRequest and .wouldMerge then "would merge." elif .withinRequest then "would not merge yet." else "goes beyond the request." end) + " " + .notes' "$out/review/review.json"
    echo
    echo "**Tests:** passed in a clean copy. **Cost:** \$$cost, as reported by Claude Code. [See the run]($run_url)."
    printf '\n<details><summary>Plan</summary>\n\n'; jq -r .plan "$out/plan/plan.json"; printf '\n\n</details>\n'
  } | quiet > "$tmp/body.md"
  open_pr() {
    gh pr create --repo "$GITHUB_REPOSITORY" --head "$branch" --base "$(jq -r .repository.default_branch "$GITHUB_EVENT_PATH")" \
      --title "$title" --body-file "$tmp/body.md" "$@"
  }
  # Private repositories on some GitHub plans have no draft pull requests.
  open_pr --draft || open_pr ||
    die "Could not open the pull request. The work is on the branch $branch. In Settings > Actions > General, allow GitHub Actions to create pull requests."
}

failed() {
  step=$(jq -r '[to_entries[] | select(.value.result == "failure") | .key] | join(", ")' <<< "$RESULTS")
  gh issue comment "$issue" --repo "$GITHUB_REPOSITORY" \
    --body "The factory stopped at this step: **$step**. No pull request was opened. [See why]($run_url)."
}

case "${1:-}" in
  plan | ask | build | check | review | publish | failed) "$1" ;;
  *) die "Unknown step: ${1:-}" ;;
esac
