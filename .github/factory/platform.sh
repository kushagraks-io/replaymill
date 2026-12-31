#!/usr/bin/env bash
# The parts of the factory that depend on GitHub. factory.sh reads this file.
# shellcheck disable=SC2034,SC2154
factory_temp=$RUNNER_TEMP
run_url=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID
run_id=$GITHUB_RUN_ID-${GITHUB_RUN_ATTEMPT:-1}
issue=$(jq -r .issue.number "$GITHUB_EVENT_PATH")
change_request="pull request"
commit_name="github-actions[bot]"
commit_email="41898282+github-actions[bot]@users.noreply.github.com"

# What the factory may not change: its own rules, and workflows.
protected=(.github .replaymill)
protected_names=".github or .replaymill"

die() { echo "::error::$1"; exit 1; }

# Shows untrusted text in the log, without letting it give commands to the runner.
show() { sed -e 's/::/: :/g' -e 's/##\[/# #[/g'; }

# Agent text for GitHub, without notifying anyone it names.
quiet() { sed 's/@/@\xE2\x80\x8B/g'; }

# The workflow file gives each job only the credentials it needs.
guard() { :; }

issue_title() { jq -r .issue.title "$GITHUB_EVENT_PATH"; }
issue_body() { jq -r '.issue.body // ""' "$GITHUB_EVENT_PATH"; }

# Tells the workflow whether to build or to ask.
planned() { echo "ready=$1" >> "$GITHUB_OUTPUT"; }

comment() { gh issue comment "$issue" --repo "$GITHUB_REPOSITORY" --body-file "$1"; }

push() { git push -q origin "HEAD:refs/heads/$1"; }

# Opens a pull request from the branch $1 with the title $2 and the text in the file $3.
open_change() {
  open_pr() {
    gh pr create --repo "$GITHUB_REPOSITORY" --head "$branch" --base "$(jq -r .repository.default_branch "$GITHUB_EVENT_PATH")" \
      --title "$title" --body-file "$body" "$@"
  }
  local branch=$1 title=$2 body=$3
  # Private repositories on some GitHub plans have no draft pull requests.
  open_pr --draft || open_pr ||
    die "Could not open the pull request. The work is on the branch $branch. In Settings > Actions > General, allow GitHub Actions to create pull requests."
}

failed_steps() { jq -r '[to_entries[] | select(.value.result == "failure") | .key] | join(", ")' <<< "$RESULTS"; }
