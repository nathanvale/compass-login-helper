import { readFileSync } from "node:fs";
import { join } from "node:path";
import { markedBlockOf, markedBlockProblems } from "./marked-block.ts";

export const standardsBlockName = "agent-repo-template-coding-standards";
export const checkRoutesBlockName = "agent-repo-template-check-routes";
export const namingRoutesBlockName = "agent-repo-template-naming-routes";
export const upgradeRoutesBlockName = "agent-repo-template-upgrade-routes";
const templateFile = ".template.json";

type RecordedBlock = {
  readonly file: string;
  readonly block: string;
  readonly field: string;
};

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

if (import.meta.main) {
  try {
    const problems = recordedBlockProblems(join(import.meta.dir, ".."));
    process.stderr.write(problems.map((problem) => `${problem}\n`).join(""));
    process.exitCode = problems.length > 0 ? 1 : 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${reason}\n`);
    process.exitCode = 2;
  }
}
