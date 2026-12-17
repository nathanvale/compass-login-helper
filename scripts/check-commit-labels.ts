import {
  formatLabelRefusal,
  type LabelRefusal,
  labelRefusals,
  labelRepair,
  pullRequestTitleRefusals,
  type RangeCommit,
  rangeCommits,
  stagedLabelRefusals,
  stagedRepairs,
} from "./commit-labels/labels.ts";
import { entryRefusalOf, runEntry } from "./refusal-entry.ts";

function messageFileArgument(argv: readonly string[]): string | undefined {
  const at = argv.indexOf("--message-file");
  return at === -1 ? undefined : argv[at + 1];
}

function checkStagedCommitLabel(root: string, messageFile: string): number {
  const staged = stagedLabelRefusals(root, messageFile, process.env);
  if (!staged.ok) {
    process.stderr.write(`commit-msg: ${staged.reason}\n`);
    return 1;
  }
  if (staged.refusals.length === 0) return 0;
  process.stderr.write(
    `commit-msg: ${staged.refusals.map(formatLabelRefusal).join("\n")}\nRepair: ${stagedRepairs.label}.\n`,
  );
  return 1;
}

function checkCommitLabels(): number {
  const root = process.cwd();
  const messageFile = messageFileArgument(process.argv.slice(2));
  if (messageFile !== undefined)
    return checkStagedCommitLabel(root, messageFile);
  const base = process.env.BASE ?? "origin/main";
  const commits: readonly RangeCommit[] = rangeCommits(root, base, "HEAD");
  const refusals: readonly LabelRefusal[] = [
    ...labelRefusals(commits),
    ...pullRequestTitleRefusals({
      root,
      base,
      head: "HEAD",
      title: process.env.PR_TITLE,
    }),
  ];
  if (refusals.length === 0) return 0;
  process.stderr.write(
    `${refusals.map(formatLabelRefusal).join("\n")}\nRepair: ${labelRepair} (bun run check:commit-labels, or BASE=<commit> bun run check:commit-labels).\n`,
  );
  return 1;
}

if (import.meta.main)
  await runEntry(entryRefusalOf("check:commit-labels"), checkCommitLabels);
