#!/usr/bin/env bash
# Run by .github/workflows/update-runner.yml after update-runner.mjs. With VERSION set, proposes the
# updated Dockerfile. Without it the runner is up to date, so closes any issue left from last time.
set -euo pipefail

branch=update-runner
prefix="Update the GitHub runner to "

issue=$(gh issue list --state open --author "github-actions[bot]" --limit 100 --json number,title \
  --jq "[.[] | select(.title | startswith(\"$prefix\"))][0].number // empty")

if [ -z "${VERSION:-}" ]; then
  if [ -n "$issue" ]; then
    gh issue close "$issue" --comment "The runner is up to date."
  fi
  exit 0
fi

title="$prefix$VERSION"
notes="https://github.com/actions/runner/releases/tag/v$VERSION"

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git switch -c "$branch"
git commit -am "build: update the GitHub runner to $VERSION"
git push --force origin "$branch"

body="Updates the runner in the container image to [$VERSION]($notes). The image builds with it.

GitHub stops giving jobs to old runner versions, so merge and deploy this soon."
pr=$(gh pr list --head "$branch" --base "$BASE" --state open --json number --jq '.[0].number // empty')
if [ -n "$pr" ]; then
  gh pr edit "$pr" --title "$title" --body "$body"
  exit 0
fi
if gh pr create --head "$branch" --base "$BASE" --title "$title" --body "$body"; then
  exit 0
fi

# By default, GitHub does not let workflows create pull requests. An issue still notifies people.
echo "::notice::Could not create a pull request, so opening an issue instead."
link="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/compare/$BASE...$branch?expand=1"
body="Runner [$VERSION]($notes) is out, and the image builds with it. **[Create the pull request]($link)**, then merge and deploy it.

GitHub stops giving jobs to old runner versions, so do this soon.

To get a pull request instead of this issue next time, turn on **Allow GitHub Actions to create and approve pull requests** in the repository's Actions settings."
if [ -n "$issue" ]; then
  gh issue edit "$issue" --title "$title" --body "$body"
else
  gh issue create --title "$title" --body "$body"
fi
