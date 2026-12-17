# Issue tracker: GitHub

Issues for `<owner>/compass-login-helper` live in GitHub Issues. Replace `<owner>` with the repository's GitHub owner, and name any tracker that syncs them.

Write this repository's own lines above or below the Marked block. Bootstrap wrote the block, and the Template upgrade rewrites it; a check refuses a hand edit inside it.

<!-- BEGIN:agent-repo-template-issue-tracker -->

Specs, tickets and Wayfinder maps are GitHub issues; keep them out of the repository's files. Use `gh` for every operation. Labels are in [triage-labels.md](triage-labels.md); a problem met outside a task follows [support-tracker.md](support-tracker.md).

## Commands

- **Open blockers**: `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`.
- **Close**: `gh issue comment <n> --body-file <file>`, then `gh issue close <n>`. On an issue that is already closed, `gh issue close <n> --comment <text>` drops the comment and still exits 0, so comment first.

A skill that says "publish to the issue tracker" means create an issue; "fetch the relevant ticket" means read it.

## Pull requests

**PRs as a request surface: no.** `/triage` reads this flag; pull requests carry changes, not requests. Opening, reviewing and merging one follows the [pull request workflow](pull-requests.md).

## Wayfinding operations

Used by `/wayfinder`. A **map** is one issue; its **tickets** are sub-issues.

- **Map**: labelled `wayfinder:map`; the `wayfinder` skill owns its body.
- **Ticket**: a sub-issue of the map, labelled `wayfinder:<type>` (`task`, `research`, `prototype` or `grilling`).
- **Frontier**: from `gh issue view <map> --json subIssues`, the open sub-issues with zero open blockers and no assignee; the first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: comment the answer, close the ticket, then add a one-line gist and link to the map's Decisions so far.

<!-- END:agent-repo-template-issue-tracker -->
