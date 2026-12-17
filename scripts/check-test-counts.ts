import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { branchChanges, zeroSeparated } from "./branch-changes.ts";
import { entryRefusalOf, runEntry } from "./refusal-entry.ts";
import {
  readTestRunReportAt,
  testCountOf,
} from "../tests/support/test-run-report.ts";

type TestCounts = ReadonlyMap<string, number>;

type ReportsRead =
  | { readonly kind: "read"; readonly counts: TestCounts }
  | { readonly kind: "missing"; readonly cause: string };

type FileChange = {
  readonly mainPath: string;
  readonly headPath: string | undefined;
  readonly added: boolean;
};

type RemovalStatement = {
  readonly path: string;
  readonly tests: number;
};

type DroppedFile = {
  readonly path: string;
  readonly main: number;
  readonly head: number;
  readonly stated: number;
};

type TestCountResult = {
  readonly dropped: readonly DroppedFile[];
  readonly uncounted: readonly string[];
};

const reportName = "junit.xml";
const reportFolder = ".test-results";
const skippedFolders = new Set([".git", ".worktrees", "node_modules"]);
const statementPattern = /^Tests removed: (\S+) (\d+): \S/;
const statementForm = "Tests removed: <path> <count>: <reason>";
const testFilePattern = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

function reportFiles(folder: string): string[] {
  const found: string[] = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory() && !skippedFolders.has(entry.name)) visit(path);
      else if (
        entry.isFile() &&
        entry.name === reportName &&
        (current === folder || current.endsWith(`${sep}${reportFolder}`))
      )
        found.push(path);
    }
  };
  visit(folder);
  return found.sort();
}

function packageFolderOf(folder: string, report: string): string {
  const parent = relative(folder, dirname(report)).split(sep).join("/");
  if (parent === "" || parent === reportFolder) return "";
  return parent.endsWith(`/${reportFolder}`)
    ? parent.slice(0, -`/${reportFolder}`.length)
    : parent;
}

function readReports(folder: string): ReportsRead {
  let reports: string[];
  try {
    reports = reportFiles(folder);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return { kind: "missing", cause: `${folder} cannot be read (${cause})` };
  }
  if (reports.length === 0)
    return { kind: "missing", cause: `${folder} holds no ${reportName}` };
  const counts = new Map<string, number>();
  for (const report of reports) {
    const read = readTestRunReportAt(report);
    if (read.kind === "unreadable")
      return {
        kind: "missing",
        cause: `${report} is not a Bun JUnit report`,
      };
    const prefix = packageFolderOf(folder, report);
    for (const file of read.files) {
      const path = posix.join(prefix, file.file);
      counts.set(path, (counts.get(path) ?? 0) + testCountOf(file));
    }
  }
  return { kind: "read", counts };
}

function fileChanges(nameStatus: readonly string[]): FileChange[] {
  const changes: FileChange[] = [];
  for (let at = 0; at < nameStatus.length; ) {
    const status = nameStatus[at] ?? "";
    const path = nameStatus[at + 1] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      if (status.startsWith("R"))
        changes.push({
          mainPath: path,
          headPath: nameStatus[at + 2],
          added: false,
        });
      at += 3;
      continue;
    }
    changes.push({
      mainPath: path,
      headPath: status === "D" ? undefined : path,
      added: status === "A",
    });
    at += 2;
  }
  return changes;
}

function removalStatements(
  root: string,
  changedPaths: readonly string[],
): RemovalStatement[] {
  return changedPaths
    .filter((path) => /^\.changeset\/.+\.md$/.test(path))
    .flatMap((path) => {
      let text: string;
      try {
        text = readFileSync(join(root, path), "utf8");
      } catch {
        return [];
      }
      return text.split("\n").flatMap((line) => {
        const found = statementPattern.exec(line.trim());
        return found === null
          ? []
          : [{ path: found[1] ?? "", tests: Number(found[2]) }];
      });
    });
}

function judgeTestCounts(input: {
  readonly main: TestCounts;
  readonly head: TestCounts;
  readonly changes: readonly FileChange[];
  readonly statements: readonly RemovalStatement[];
}): TestCountResult {
  const uncounted = input.changes.flatMap(({ mainPath, headPath, added }) =>
    !added &&
    !input.main.has(mainPath) &&
    (testFilePattern.test(mainPath) ||
      (headPath !== undefined && input.head.has(headPath)))
      ? [mainPath]
      : [],
  );
  const dropped = input.changes.flatMap(({ mainPath, headPath }) => {
    const main = input.main.get(mainPath);
    if (main === undefined) return [];
    const head = headPath === undefined ? 0 : (input.head.get(headPath) ?? 0);
    const stated = input.statements
      .filter((statement) => statement.path === mainPath)
      .reduce((total, statement) => total + statement.tests, 0);
    return main - head > stated ? [{ path: mainPath, main, head, stated }] : [];
  });
  return { dropped, uncounted };
}

function droppedLine(base: string, file: DroppedFile): string {
  return `${file.path} runs ${file.head} test(s) where main ${base.slice(0, 12)} ran ${file.main}: ${file.main - file.head - file.stated} removed test(s) are not stated (${file.stated} stated).`;
}

function uncountedLine(base: string, path: string): string {
  return `${path} is a test file at main ${base.slice(0, 12)}, but main's test reports hold no count for it. A missing count is never read as zero, so this check cannot tell whether the pull request removed tests from it.`;
}

function checkTestCounts(): number {
  const root = process.cwd();
  const base = process.env.BASE ?? "origin/main";
  const mainReports = process.env.MAIN_TEST_RESULTS ?? "";
  const rerun = "bun run check:test-counts";
  const main =
    mainReports === ""
      ? ({
          kind: "missing",
          cause: "MAIN_TEST_RESULTS names no folder",
        } as const)
      : readReports(mainReports);
  if (main.kind === "missing") {
    process.stderr.write(
      `Main's test reports for ${base} are missing: ${main.cause}. A missing count is never read as zero, so this check cannot tell which tests the pull request removed. Repair: rerun the Hosted check on main at ${base} so it uploads its test-results artifact (gh run rerun <run>), then rerun this job; locally, download it with gh run download <run> -n test-results -D <folder> and run MAIN_TEST_RESULTS=<folder> BASE=${base} ${rerun}.\n`,
    );
    return 1;
  }
  const head = readReports(root);
  const { mergeBase, changedPaths, git } = branchChanges({
    root,
    base,
    rerun,
  });
  const changes = fileChanges(
    zeroSeparated(
      git(
        "diff",
        "--name-status",
        "-z",
        "--find-renames",
        "--no-relative",
        mergeBase,
      ),
    ),
  );
  const result = judgeTestCounts({
    main: main.counts,
    head: head.kind === "read" ? head.counts : new Map(),
    changes,
    statements: removalStatements(root, changedPaths),
  });
  const unrun = changes.filter(
    ({ mainPath, headPath }) =>
      headPath !== undefined && main.counts.has(mainPath),
  );
  if (head.kind === "missing" && unrun.length > 0) {
    process.stderr.write(
      `This branch changes ${unrun.length} test file(s) (first: ${JSON.stringify(unrun[0]?.headPath)}) but its own test reports are missing: ${head.cause}. Repair: run the tests with their JUnit reports first (CI=true bun run test; a run without CI=true writes none), then run ${rerun} again.\n`,
    );
    return 1;
  }
  if (result.uncounted.length > 0)
    process.stderr.write(
      `${result.uncounted.map((path) => uncountedLine(base, path)).join("\n")}\nRepair: rerun the Hosted check on main at ${base} so its test-results artifact holds every shard's report (gh run rerun <run>), then rerun this job; locally, download it with gh run download <run> -n test-results -D <folder> and run MAIN_TEST_RESULTS=<folder> BASE=${base} ${rerun}.\n`,
    );
  if (result.dropped.length > 0)
    process.stderr.write(
      `${result.dropped.map((file) => droppedLine(base, file)).join("\n")}\nRepair: restore the removed tests, or state each removal in this pull request's changeset as a line "${statementForm}" (bun run --bun changeset add), then run ${rerun} again.\n`,
    );
  return result.uncounted.length > 0 || result.dropped.length > 0 ? 1 : 0;
}

if (import.meta.main)
  await runEntry(entryRefusalOf("check:test-counts"), checkTestCounts);
