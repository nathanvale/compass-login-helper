# Pull requests

Write this repository's own lines above or below the Marked block. Bootstrap wrote the block, and the Template upgrade rewrites it; a check refuses a hand edit inside it. Who reviews, which review bots run and when to ask them belong outside it.

<!-- BEGIN:agent-repo-template-pull-request-rules -->

## Shared rules

- Open a pull request only when the work is ready for review, and never as a draft: review bots skip drafts.
- The title follows the commit rules: it starts with a conventional commit type (such as `feat:`, `fix:`, `chore:` or `docs:`), and neither the title nor the body carries an em or en dash outside backticks.
- Write the body's Decision section as the Check routes in [AGENTS.md](../../AGENTS.md) say.
- Bring the branch up to date by fetching `origin` and merging `origin/main` into it. Never rebase the branch or force-push.
- Merge with a method the repository's settings allow (read them with `gh repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed`), at the reviewed head: `gh pr merge <n> --<method> --match-head-commit <sha>`. Never merge with `--admin` or past a required check or review.

<!-- END:agent-repo-template-pull-request-rules -->
