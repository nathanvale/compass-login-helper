import {
  formatLabelRefusal,
  type LabelRefusal,
  labelRefusals,
  labelRepair,
  pullRequestTitleRefusals,
  type RangeCommit,
  rangeCommits,
} from "./commit-labels/labels.ts";

if (import.meta.main) {
  const base = process.env.BASE ?? "origin/main";
  const commits: readonly RangeCommit[] = rangeCommits(
    process.cwd(),
    base,
    "HEAD",
  );
  const refusals: readonly LabelRefusal[] = [
    ...labelRefusals(commits),
    ...pullRequestTitleRefusals({
      root: process.cwd(),
      base,
      head: "HEAD",
      title: process.env.PR_TITLE,
    }),
  ];

  if (refusals.length > 0) {
    process.stderr.write(
      `${refusals.map(formatLabelRefusal).join("\n")}\nRepair: ${labelRepair} (bun run check:commit-labels, or BASE=<commit> bun run check:commit-labels).\n`,
    );
    process.exitCode = 1;
  }
}
