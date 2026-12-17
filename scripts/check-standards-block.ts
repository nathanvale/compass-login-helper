import { readFileSync } from "node:fs";
import { join } from "node:path";
import { markedBlockOf, markedBlockProblems } from "./marked-block.ts";
import { runEntry } from "./refusal-entry.ts";

export const standardsBlockName = "agent-repo-template-coding-standards";
export const checkRoutesBlockName = "agent-repo-template-check-routes";
export const namingRoutesBlockName = "agent-repo-template-naming-routes";
export const upgradeRoutesBlockName = "agent-repo-template-upgrade-routes";
export const agentSkillsBlockName = "agent-repo-template-agent-skills";
export const pullRequestsBlockName = "agent-repo-template-pull-requests";
export const pullRequestRulesBlockName =
  "agent-repo-template-pull-request-rules";
export const issueTrackerBlockName = "agent-repo-template-issue-tracker";
export const supportTrackerBlockName = "agent-repo-template-support-tracker";
export const triageLabelsBlockName = "agent-repo-template-triage-labels";
export const domainDocsBlockName = "agent-repo-template-domain-docs";
const templateFile = ".template.json";

type RecordedBlock = {
  readonly file: string;
  readonly block: string;
  readonly field: string;
};

export const agentDocBlocks = [
  {
    file: "docs/agents/issue-tracker.md",
    block: issueTrackerBlockName,
    field: "issueTrackerBlockSha256",
  },
  {
    file: "docs/agents/support-tracker.md",
    block: supportTrackerBlockName,
    field: "supportTrackerBlockSha256",
  },
  {
    file: "docs/agents/triage-labels.md",
    block: triageLabelsBlockName,
    field: "triageLabelsBlockSha256",
  },
  {
    file: "docs/agents/domain.md",
    block: domainDocsBlockName,
    field: "domainDocsBlockSha256",
  },
  {
    file: "docs/agents/pull-requests.md",
    block: pullRequestRulesBlockName,
    field: "pullRequestRulesBlockSha256",
  },
] as const satisfies readonly RecordedBlock[];

const recordedBlocks: readonly RecordedBlock[] = [
  {
    file: "CODING_STANDARDS.md",
    block: standardsBlockName,
    field: "codingStandardsBlockSha256",
  },
  {
    file: "AGENTS.md",
    block: checkRoutesBlockName,
    field: "checkRoutesBlockSha256",
  },
  {
    file: "AGENTS.md",
    block: namingRoutesBlockName,
    field: "namingRoutesBlockSha256",
  },
  {
    file: "AGENTS.md",
    block: upgradeRoutesBlockName,
    field: "upgradeRoutesBlockSha256",
  },
  {
    file: "AGENTS.md",
    block: agentSkillsBlockName,
    field: "agentSkillsBlockSha256",
  },
  {
    file: "AGENTS.md",
    block: pullRequestsBlockName,
    field: "pullRequestsBlockSha256",
  },
  ...agentDocBlocks,
];

function recordedSha256(root: string, field: string): string {
  const parsed: unknown = JSON.parse(
    readFileSync(join(root, templateFile), "utf8"),
  );
  const recorded: unknown =
    typeof parsed === "object" && parsed !== null
      ? new Map(Object.entries(parsed)).get(field)
      : undefined;
  if (typeof recorded !== "string")
    throw new Error(
      `${templateFile} has no "${field}" string. Repair: restore the field, or run the Template upgrade.`,
    );
  return recorded;
}

export function routeCommandProblems(
  block: string,
  scripts: readonly string[],
): string[] {
  const named = [
    ...block.matchAll(/(?:`|&& )bun run (?:--silent )?([\w:-]+)/g),
  ].map(([, script = ""]) => script);
  return [...new Set(named)]
    .filter((script) => !scripts.includes(script))
    .map(
      (script) =>
        `The block names bun run ${script}, and package.json has no script ${script}. Repair: name a script the repository has, or add the script.`,
    );
}

function scriptNames(root: string): string[] {
  const parsed: unknown = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const scripts: unknown =
    typeof parsed === "object" && parsed !== null
      ? new Map(Object.entries(parsed)).get("scripts")
      : undefined;
  return typeof scripts === "object" && scripts !== null
    ? Object.keys(scripts)
    : [];
}

function recordedBlockProblems(root: string): string[] {
  const scripts = scriptNames(root);
  return recordedBlocks.flatMap(({ file, block, field }) => {
    const text = readFileSync(join(root, file), "utf8");
    const problems = markedBlockProblems(
      text,
      block,
      recordedSha256(root, field),
    );
    const routes =
      block === standardsBlockName ||
      block === upgradeRoutesBlockName ||
      problems.length > 0
        ? []
        : routeCommandProblems(markedBlockOf(text, block), scripts);
    return [...problems, ...routes].map((problem) => `${file}: ${problem}`);
  });
}

if (import.meta.main)
  await runEntry(
    {
      check: "check:standards-block",
      repair:
        "run it from a repository that holds package.json, .template.json, CODING_STANDARDS.md, AGENTS.md and the docs/agents/ pages it checks; restore a missing or unreadable one from the Template upgrade, then run bun run check:standards-block again.",
      exitCode: 2,
    },
    () => {
      const problems = recordedBlockProblems(join(import.meta.dir, ".."));
      process.stderr.write(problems.map((problem) => `${problem}\n`).join(""));
      return problems.length > 0 ? 1 : 0;
    },
  );
