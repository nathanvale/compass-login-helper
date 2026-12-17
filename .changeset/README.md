# Changesets

A branch that changes `package.json` or any file under `src/` needs a changeset in this folder. In a Workspace repository that means the root `package.json` and each Workspace package's `package.json` and `src/`.

To gate more of this repository's own paths, list them as glob patterns in `package.json`: `"changesets": { "gatedPaths": ["skills/**"] }`. The check adds them to its own list.

- Add one: `bun run --bun changeset add --minor compass-login-helper -m "<past-tense summary>"`, then `git add .changeset`.
- An empty changeset (`bun run --bun changeset add --empty`) passes only when every gated path the branch changes is a `package.json`, as on a version pull request. A change under `src/` or to a listed path needs a changeset that names the package and its version level.
- A `major` changeset needs a later line that begins `Action:` and tells the reader what to do.
- A `template upgrade` pull request that changes a gated path gets its changeset from `upgrade apply` (`.changeset/template-upgrade-<target7>.md`): a patch for each changed package, or an empty changeset when only the root `package.json` of a Workspace repository changed.

Check before you push: `bun run check:changesets`

## Release

Cut a version pull request on a branch:

1. Check `.changeset/*.md` other than `README.md` first: if none exist, or every pending changeset is empty (no package in its front matter), there is nothing to release; stop here instead of cutting an empty version pull request. Otherwise run `bun run --bun changeset version`; any non-zero exit is a failure to report, never "nothing to release".
2. Add an empty changeset so the branch's own changeset check passes: `bun run --bun changeset add --empty`.
3. Stage `package.json`, `CHANGELOG.md`, the removed `.changeset/*.md` files and the new empty changeset with explicit paths, commit, run `bun run check:changesets`, and open a pull request for the repository owner to merge. Version pull requests only update files; never publish or tag.

One-time backfill, only for a repository that adopted Changesets after its first pull requests and whose `CHANGELOG.md` has no `## Earlier changes` heading (a repository bootstrapped from this template has Changesets from its first commit, so it skips this). `agent-gates` is a devDependency from `github:nathanvale/agent-gates`: run `bun node_modules/agent-gates/src/cli.ts changelog backfill --pull-requests <file> --changelog CHANGELOG.md --package compass-login-helper --changesets-from <n> --json`, confirm `.result.data.changelog` has one `## Earlier changes` heading, and write it to `CHANGELOG.md`.
