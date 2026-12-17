import { readFileSync } from "node:fs";
import {
  gitEnvironment,
  stagedEnvironment,
} from "../../scripts/git-environment.ts";

const testPathRules = {
  folders: ["tests", "test", "__tests__", "fixtures", "test-support"],
  fileMarks: [".test.", ".spec."],
} as const;

const testOnlyLabels = ["test"] as const;

export type RangeCommit = {
  readonly sha: string;
  readonly short: string;
  readonly subject: string;
  readonly paths: readonly string[];
};

export type LabelRefusal = RangeCommit & {
  readonly label: string;
  readonly nonTestPaths: readonly string[];
};

const labelPattern = /^([a-z]+)(?:\([^()\r\n]+\))?!?: /;

function isTestPath(path: string): boolean {
  const segments = path.split("/");
  const name = segments.at(-1) ?? "";
  const folders = segments.slice(0, -1);
  return (
    folders.some((folder) =>
      testPathRules.folders.some((each) => each === folder),
    ) || testPathRules.fileMarks.some((mark) => name.includes(mark))
  );
}

function commitLabel(subject: string): string | undefined {
  return labelPattern.exec(subject)?.[1];
}

export function labelRefusals(
  commits: readonly RangeCommit[],
): readonly LabelRefusal[] {
  return commits.flatMap((commit) => {
    const label = commitLabel(commit.subject);
    if (!testOnlyLabels.some((each) => each === label)) return [];
    const nonTestPaths = commit.paths.filter((path) => !isTestPath(path));
    return nonTestPaths.length === 0
      ? []
      : [{ ...commit, label: label ?? "", nonTestPaths }];
  });
}

export const labelRepair =
  "reword the commit or pull request title to the type that describes what it changes (for example `fix:`, `feat:` or `refactor:`), or move its non-test paths into their own commit, then run the commit label gate again";

export function formatLabelRefusal(refusal: LabelRefusal): string {
  return `${refusal.short} "${refusal.subject}" is labelled \`${refusal.label}\` but changes non-test paths: ${refusal.nonTestPaths.join(", ")}.`;
}

const rangeGitRepair =
  "fetch the base with full history (for example git fetch origin main), then run the commit label gate again";

function git(
  root: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = gitEnvironment(
    process.env,
  ),
  repair: string = rangeGitRepair,
): string {
  const ran = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  if (ran.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} exited ${String(ran.exitCode)}: ${ran.stderr.toString().trim()}. Repair: ${repair}.`,
    );
  return ran.stdout.toString();
}

export function rangeCommits(
  root: string,
  base: string,
  head: string,
): readonly RangeCommit[] {
  const listed = git(root, [
    "rev-list",
    "--no-merges",
    "--reverse",
    "--no-commit-header",
    "--format=%H %h %s",
    head,
    "--not",
    base,
  ]);
  return listed
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha = "", short = "", ...subject] = line.split(" ");
      const paths = git(root, [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "--no-renames",
        "--name-only",
        "-r",
        "-z",
        sha,
      ])
        .split("\0")
        .filter((path) => path !== "");
      return { sha, short, subject: subject.join(" "), paths };
    });
}

function rangePaths(
  root: string,
  base: string,
  head: string,
): readonly string[] {
  return git(root, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    `${base}...${head}`,
  ])
    .split("\0")
    .filter((path) => path !== "");
}

export function pullRequestTitleRefusals(options: {
  readonly root: string;
  readonly base: string;
  readonly head: string;
  readonly title: string | undefined;
}): readonly LabelRefusal[] {
  const title = options.title?.trim();
  if (title === undefined || title === "") return [];
  const label = commitLabel(title);
  if (!testOnlyLabels.some((each) => each === label)) return [];
  const paths = rangePaths(options.root, options.base, options.head);
  return labelRefusals([
    {
      sha: "PR_TITLE",
      short: "pull request title",
      subject: title,
      paths,
    },
  ]);
}

export const stagedRepairs = {
  label: `${labelRepair} (at commit time, reword the subject with git commit -m, or unstage the non-test paths with git restore --staged and commit them on their own)`,
  read: "run git commit from inside the repository so Git hands the commit-msg hook its own message file and index, then commit again",
} as const;

function messageSubject(message: string): string {
  return (
    message
      .split(/\r?\n/)
      .find((line) => line.trim() !== "" && !line.startsWith("#"))
      ?.trim() ?? ""
  );
}

function stagedPaths(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  return git(
    root,
    ["diff", "--cached", "--no-renames", "--name-only", "-z"],
    stagedEnvironment(root, env),
    stagedRepairs.read,
  )
    .split("\0")
    .filter((path) => path !== "");
}

export function stagedLabelRefusals(
  root: string,
  messageFile: string,
  env: Readonly<Record<string, string | undefined>>,
):
  | { readonly ok: true; readonly refusals: readonly LabelRefusal[] }
  | { readonly ok: false; readonly reason: string } {
  let message;
  try {
    message = readFileSync(messageFile, "utf8");
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `The commit message file ${messageFile} could not be read (${cause}). Repair: ${stagedRepairs.read}.`,
    };
  }
  try {
    const paths = stagedPaths(root, env);
    return {
      ok: true,
      refusals: labelRefusals([
        {
          sha: "",
          short: "this commit",
          subject: messageSubject(message),
          paths,
        },
      ]),
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
