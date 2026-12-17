# Repository commands

The kernel's skills are installed under `.agents/skills/` (and linked under `.claude/skills/`). Read the matching skill before working:

- Write commands on the agent-cli-kernel package: read `.agents/skills/agent-cli-kernel/SKILL.md`.
- Prove that a CLI built on agent-cli-kernel really works, the way a user meets it: read `.agents/skills/verify-cli/SKILL.md`.

Use the existing repository CLI at src/cli.ts. Add commands through src/commands.ts.
Single-package repositories keep source under src/ only; use a Workspace repository under packages/ when a repository ships multiple deliverables.
Keep domain implementation in separate files and preserve one public application CLI.

Before naming a file, folder or symbol, look in the glossary first ([glossary map](GLOSSARY-MAP.md)); if it has a word for this, use it.
Names check: bun run check:names --staged, or --against <base> for a pull request.

Check command, before handing back or pushing: bun run check (it runs the branch gates; override the base with BASE=<commit>).
Every pull request that changes the package needs a changeset: run bunx changeset add (or --empty).
Smoke: bun run start --help
Source packet: https://github.com/nathanvale/compass-login-helper

## First commit

Bootstrap writes files only. Make the first commit from this folder in this order, so the install turns on the commit hook before the commit:

```sh
git init -b main
bun install --frozen-lockfile
git ls-files --others --exclude-standard -z | xargs -0 git add --
git commit -m "chore: generate the repository from the template"
```

The staging line names every path Bootstrap wrote, `bun.lock` and the `.claude/skills/` links included. Commit the links: Claude Code finds the skills through them.

<!-- BEGIN:agent-repo-template-upgrade-routes -->

## Template upgrades

`.template.json` is this repository's stamp: the template commit it was made from (`templateRevision`) and the records of the template's Marked blocks. A Template upgrade reads it from the committed HEAD and rewrites it, so never edit it by hand.

Take a Template upgrade from a checkout of the template (nathanvale/agent-repo-template), not from here, with PATH set to this repository's folder. Preview first, then apply onto a branch:

```sh
bun run upgrade plan --repository PATH
bun run upgrade apply --repository PATH
```

The template's `docs/template-upgrade.md` is the guide. A Template upgrade does not move the kernel Pin; `bun run pin:move <kernel commit> --repository PATH`, also from the template checkout, does.

<!-- END:agent-repo-template-upgrade-routes -->

<!-- BEGIN:agent-repo-template-check-routes -->

## Check routes

- Apply safe lint fixes: `bunx eslint . --fix --fix-type layout,suggestion` (never `problem` fixes); preview with `--fix-dry-run -f json`.
- Before adding a file: `bunx fallow guard --format json --quiet <path>` names the architecture zone and rules that apply to it.
- Opening a pull request: run `bunx fallow decision-surface --base origin/main --format json --quiet` and write its questions in the Decision section of the body, headed "Decisions in this change".

<!-- END:agent-repo-template-check-routes -->

<!-- BEGIN:agent-repo-template-naming-routes -->

## Naming routes

- While designing, run `domain-modeling`: it finds the terms and records them in `GLOSSARY.md`.
- To structure or audit the glossary (one preferred term per concept, synonyms on _Avoid_), run `taxonomy-design`.

<!-- END:agent-repo-template-naming-routes -->

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": true` in the root `turbo.json` or `turbo.jsonc` to opt in; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

## Comments

Lint refuses a comment in code, so say it in a name, a type or a test title.
A comment that opens with `Platform:` or `Interface:` makes a claim that a reviewer checks. It is not a way to keep a comment.

The lint rule files in config/ are the template's. Change a lint rule in the template, not here.

<!-- BEGIN:agent-repo-template-agent-skills -->

## Agent skills

### Issue tracker

Issues, specs, tickets and labels live in GitHub Issues on this repository. See [issue-tracker.md](docs/agents/issue-tracker.md).

- Wayfinder map, frontier or claim: see [Wayfinding operations](docs/agents/issue-tracker.md#wayfinding-operations).
- Problem found outside your task (defect, weak test, stale doc, missing gate), here or upstream in the kernel or template: see [support-tracker.md](docs/agents/support-tracker.md).

### Triage labels

Each triage role named by a skill uses its own label. See [triage-labels.md](docs/agents/triage-labels.md).

### Domain docs

[GLOSSARY-MAP.md](GLOSSARY-MAP.md) names the glossary that owns each word, starting with `GLOSSARY.md`, and `docs/adr/`, when it exists, holds the decision records. Read them before exploring an area. See [domain.md](docs/agents/domain.md).

<!-- END:agent-repo-template-agent-skills -->

<!-- BEGIN:agent-repo-template-pull-requests -->

## Pull requests

- For opening, reviewing, or merging a pull request, follow the [pull request workflow](docs/agents/pull-requests.md).

<!-- END:agent-repo-template-pull-requests -->
