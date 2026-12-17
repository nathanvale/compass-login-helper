import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import * as junit from "../tests/support/test-run-report.ts";
import { runEntry } from "./refusal-entry.ts";
const { hostedCheckReportArgs, outfileOf, testTimeoutArgs } = junit;
export const { hostedCheckTestResultsFolder } = junit;
export { hostedCheckReportArgs };

export type TestRunEnvironment = Readonly<Record<string, string | undefined>>;
export const testRunFolderVariable = "TEST_RUN_FOLDER";
export const testRunProcessVariable = "TEST_RUN_PID";
export const faultResultStoreVariable = "FAULT_RESULT_STORE";
export const teardownMark = ".test-run-teardown";
export const testRunProcessMark = ".test-run-process";
const bareTempMilliseconds = 10_000;
const signalGraceMilliseconds = 2_000;
const runFolderPrefix = "test-run-";
const startingFolderPattern = new RegExp(`^${runFolderPrefix}([1-9]\\d*)-`);
const missingCodes = new Set<unknown>(["ENOENT", "ENOTDIR"]);
const stoppedCodes = new Set<unknown>(["ESRCH", "EPERM"]);
const liveMarkPattern = new RegExp(
  `^${testRunProcessVariable}=([1-9]\\d*)\\n$`,
);
const markFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
function writeProcessMark(runFolder: string, pid: number): number {
  const tempMark = join(runFolder, `${testRunProcessMark}.tmp`);
  const fd = openSync(
    tempMark,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_RDWR |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, `${testRunProcessVariable}=${pid}\n`);
    renameSync(tempMark, join(runFolder, testRunProcessMark));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
export function insideFolder(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way === "" || (!way.startsWith("..") && !isAbsolute(way));
}
export function stopProcess(
  pid: number,
  group: boolean,
  signal: NodeJS.Signals = "SIGKILL",
): void {
  try {
    process.kill(group ? -pid : pid, signal);
  } catch (error) {
    if (!stoppedCodes.has(Reflect.get(Object(error), "code"))) throw error;
  }
}
function namesIn(folder: string): Set<string> {
  try {
    return new Set(readdirSync(folder));
  } catch (error) {
    if (missingCodes.has(Reflect.get(Object(error), "code"))) return new Set();
    throw error;
  }
}
const realFolder = (path: string) => realpathSync.native(path);
function bareTemp(bun: string = process.execPath): string {
  const child = Bun.spawnSync(
    [bun, "-e", "process.stdout.write(require('node:os').tmpdir())"],
    {
      env: {},
      stdout: "pipe",
      stderr: "pipe",
      timeout: bareTempMilliseconds,
      killSignal: "SIGKILL",
    },
  );
  if (child.exitedDueToTimeout || child.exitCode !== 0) {
    const why = child.exitedDueToTimeout
      ? `timed out after ${bareTempMilliseconds} ms`
      : `exited ${String(child.exitCode)}: ${child.stderr.toString().trim() || "(no output)"}`;
    throw new Error(
      `Reading the bare system temp folder with ${bun} ${why}. Repair: check that Bun starts cleanly, then run the tests again.`,
    );
  }
  return child.stdout.toString();
}

export function leftoverFolders(
  env: TestRunEnvironment,
  bun: string = process.execPath,
): string[] {
  if (env[testRunFolderVariable] !== undefined) return [];
  const folders = [env.STATE_TEST_DIR, env.TMPDIR || tmpdir(), bareTemp(bun)]
    .filter(
      (folder): folder is string =>
        folder !== undefined && folder !== "" && existsSync(folder),
    )
    .map(realFolder);
  return [...new Set(folders)];
}

export type TestRunOptions = {
  readonly cwd: string;
  readonly env: TestRunEnvironment;
  readonly leftoverFolders: readonly string[];
  readonly strict: boolean;
  readonly report: (line: string) => void;
  readonly limitMilliseconds?: number;
  readonly graceMilliseconds?: number;
  readonly leftoverOwner?: number;
};

function readProcessMark(folder: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(join(folder, testRunProcessMark), markFlags);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return undefined;
    const buffer = new Uint8Array(64);
    const bytes = readSync(fd, buffer, 0, 64, 0);
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(buffer.subarray(0, bytes));
    const pid = Number(liveMarkPattern.exec(text)?.[1]);
    if (!Number.isSafeInteger(pid)) return undefined;
    return pid;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Reflect.get(Object(error), "code") === "EPERM";
  }
}
function entryKind(path: string): "directory" | "missing" | "other" {
  try {
    return lstatSync(path).isDirectory() ? "directory" : "other";
  } catch (error) {
    return missingCodes.has(Reflect.get(Object(error), "code"))
      ? "missing"
      : "other";
  }
}
function isStartingRunFolder(path: string): boolean {
  const pid = Number(startingFolderPattern.exec(basename(path))?.[1]);
  return Number.isSafeInteger(pid) && processAlive(pid);
}
function hasMarkEntry(path: string): boolean {
  try {
    return (
      lstatSync(join(path, testRunProcessMark), { throwIfNoEntry: false }) !==
      undefined
    );
  } catch {
    return false;
  }
}

function isLiveRunFolder(path: string): boolean {
  const kind = entryKind(path);
  if (kind !== "directory") return kind === "missing";
  const pid = readProcessMark(path);
  if (pid !== undefined) return processAlive(pid);
  if (hasMarkEntry(path)) return false;
  return isStartingRunFolder(path);
}

const bunNodeFolder = `bun-node-${process.getuid?.()}-${Bun.revision.slice(0, 9)}`;

function isBunOwnFolder(
  folder: string,
  name: string,
  stateFolder: string | undefined,
): boolean {
  if (name !== bunNodeFolder || folder === stateFolder) return false;
  try {
    return lstatSync(join(folder, name)).isDirectory();
  } catch {
    return false;
  }
}

function ownedBy(path: string, owner: number | undefined): boolean {
  if (owner === undefined) return true;
  try {
    return lstatSync(path).uid === owner;
  } catch {
    return true;
  }
}

function leftoversOf(
  folders: readonly string[],
  before: ReadonlyMap<string, Set<string>>,
  runFolder: string,
  stateFolder: string | undefined,
  owner: number | undefined,
): string[] {
  return folders.flatMap((folder) =>
    [...namesIn(folder)]
      .filter(
        (name) =>
          !isBunOwnFolder(folder, name, stateFolder) &&
          !before.get(folder)?.has(name),
      )
      .map((name) => join(folder, name))
      .filter(
        (path) =>
          path !== runFolder && ownedBy(path, owner) && !isLiveRunFolder(path),
      ),
  );
}

export type TestRunResult = {
  readonly exitCode: number;
  readonly signalCode: NodeJS.Signals | null;
};

function startBunTest(
  args: readonly string[],
  options: TestRunOptions,
  runFolder: string,
) {
  return Bun.spawn([process.execPath, "test", ...args], {
    cwd: options.cwd,
    env: {
      ...options.env,
      STATE_TEST_DIR: runFolder,
      TMP: runFolder,
      TEMP: runFolder,
      TMPDIR: runFolder,
      [testRunFolderVariable]: runFolder,
      [testRunProcessVariable]: String(process.pid),
      [faultResultStoreVariable]: "off",
    },
    stdio: ["inherit", "inherit", "pipe"],
    detached: true,
  });
}

async function finished(
  child: ReturnType<typeof startBunTest>,
  options: TestRunOptions,
): Promise<number> {
  const { graceMilliseconds = signalGraceMilliseconds } = options;
  const killGroup = () => stopProcess(child.pid, true, "SIGKILL");
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let forwarded = false;
  const forward = (signal: NodeJS.Signals) => {
    if (forwarded) {
      clearTimeout(escalation);
      killGroup();
      return;
    }
    forwarded = true;
    stopProcess(child.pid, true, signal);
    escalation = setTimeout(killGroup, graceMilliseconds);
  };
  const limit =
    options.limitMilliseconds === undefined
      ? undefined
      : setTimeout(forward, options.limitMilliseconds, "SIGTERM");
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, forward);
  try {
    return await child.exited;
  } finally {
    clearTimeout(limit);
    clearTimeout(escalation);
    for (const signal of signals) process.off(signal, forward);
  }
}

function leftoverProblems(
  leftovers: readonly string[],
  options: TestRunOptions,
): string[] {
  if (leftovers.length === 0) return [];
  const list = leftovers.map((path) => `  ${path}`).join("\n");
  if (options.strict)
    return [
      `Tests left ${leftovers.length} entry(ies) in the system temp folder, outside the test run folder:\n${list}\nRepair: make temporary files under os.tmpdir() (testFolder in tests/support/test-folder.ts) and pass process.env to each child, so they land in the test run folder; write no fixed temp path. Then remove the entries above.`,
    ];
  options.report(
    `Warning: ${leftovers.length} entry(ies) appeared in the system temp folder during the test run, outside the test run folder, and this run cannot tell whether its tests or another program on this machine made them:\n${list}\nLeave them in place, since another program may own them. A strict run (CI=true, as on the Hosted check) refuses any new entry owned by the user it runs as, other than a live test run folder or Bun's own bun-node folder, and names the repair.`,
  );
  return [];
}

const reportRefusals = {
  ...junit.reportRefusals,
  cutShort: () =>
    `bun test exited 0, but its ${signalGraceMilliseconds} ms grace ended while the test run was still relaying its standard error, before Bun's summary line. Repair: read that standard error promptly, then run the tests again.`,
};

function prepareCallerReport(
  path: string | undefined,
  cwd: string,
  earlier: string | undefined,
) {
  if (earlier !== undefined || path === undefined) return earlier;
  if (path === "") return reportRefusals.malformed();
  const target = resolve(cwd, path);
  const kind = junit.reportEntryKind(target);
  if (typeof kind === "object") return reportRefusals.unreadable(kind);
  if (kind === "regular file" || kind === "symbolic link") rmSync(target);
  else if (kind !== undefined) return reportRefusals.special(target, kind);
  return undefined;
}

function readReportFile(path: string): junit.ReadTestRunReport | string {
  const kind = junit.reportEntryKind(path);
  if (kind === undefined) return reportRefusals.missing(path);
  if (typeof kind === "object") return reportRefusals.unreadable(kind);
  if (kind !== "regular file") return reportRefusals.special(path, kind);
  const report = junit.readTestRunReportAt(path);
  if (report.kind === "unreadable") return reportRefusals.unparseable(path);
  if (report.tests === 0) return reportRefusals.empty(path);
  if (report.failures > 0) return reportRefusals.failed(path, report.failures);
  return report;
}
type ReportOutcome = {
  readonly refusal: string | undefined;
  readonly skipped: readonly string[];
};
function reportOutcome(
  path: string,
  summary: junit.BunSummary,
  run: junit.GivenRun,
): ReportOutcome {
  const report = readReportFile(path);
  if (typeof report === "string") return { refusal: report, skipped: [] };
  const refusal = countRefusal(path, junit.countFiles(report, summary, run));
  return { refusal, skipped: junit.skippedTestLines(report) };
}
function countRefusal(path: string, found: junit.FileCount) {
  if (found.kind === "complete") return undefined;
  if (found.kind === "short") return reportRefusals.short(path, found);
  if (found.kind === "extra")
    return reportRefusals.extra(path, found.ran, found.listed);
  if (found.kind === "unreadable") return reportRefusals.unreadable(found);
  if (found.kind === "cut short") return reportRefusals.cutShort();
  return reportRefusals.unsummarised(found);
}
function testRunResult(
  code: number,
  rawSignal: NodeJS.Signals | number | null,
  problemCount: number,
): TestRunResult {
  const signalCode = typeof rawSignal === "string" ? rawSignal : null;
  if (code !== 0 || signalCode !== null) return { exitCode: code, signalCode };
  return { exitCode: problemCount > 0 ? 1 : 0, signalCode };
}

export async function runTests(
  givenArgs: readonly string[],
  options: TestRunOptions,
): Promise<TestRunResult> {
  const timeout = testTimeoutArgs(givenArgs, options.cwd);
  const args = [...timeout.args, ...givenArgs];
  const callerReport = outfileOf(args);
  const refusal = prepareCallerReport(
    callerReport,
    options.cwd,
    timeout.refusal,
  );
  if (refusal !== undefined) {
    options.report(refusal);
    return { exitCode: 1, signalCode: null };
  }
  const before = new Map(
    options.leftoverFolders.map((folder) => [folder, namesIn(folder)]),
  );
  const parent = realFolder(
    options.env.STATE_TEST_DIR || options.env.TMPDIR || tmpdir(),
  );
  const runFolder = realFolder(
    mkdtempSync(join(parent, `${runFolderPrefix}${process.pid}-`)),
  );
  const problems: string[] = [];
  const reportPath = resolve(
    options.cwd,
    callerReport ?? join(runFolder, ".test-run-report.xml"),
  );
  const reportArgs = ["--reporter=junit", `--reporter-outfile=${reportPath}`];
  let markFd: number | undefined;
  let child: ReturnType<typeof startBunTest> | undefined;
  let code: number;
  let marked: boolean;
  let outcome: ReportOutcome;
  let drained: (() => Promise<junit.BunSummary>) | undefined;
  try {
    markFd = writeProcessMark(runFolder, process.pid);
    child = startBunTest([...args, ...reportArgs], options, runFolder);
    drained = junit.passBunOutput(child.stderr, signalGraceMilliseconds);
    code = await finished(child, options);
  } finally {
    if (child !== undefined) stopProcess(child.pid, true);
    const summary = (await drained?.()) ?? { kind: "unreadable" };
    marked = existsSync(join(runFolder, teardownMark));
    outcome = reportOutcome(reportPath, summary, { args, cwd: options.cwd });
    if (markFd !== undefined) closeSync(markFd);
    rmSync(runFolder, { recursive: true, force: true });
  }
  for (const line of outcome.skipped) options.report(line);
  if (code === 0 && outcome.refusal !== undefined)
    problems.push(outcome.refusal);
  if (code === 0 && !marked)
    problems.push(
      `bun test did not load tests/support/test-run-folder.ts, so plain bun test is unguarded and a killed test run would leave its folder behind. Repair: add preload = ["./tests/support/test-run-folder.ts"] under [test] in bunfig.toml.`,
    );
  problems.push(
    ...leftoverProblems(
      leftoversOf(
        options.leftoverFolders,
        before,
        runFolder,
        options.env.STATE_TEST_DIR
          ? realFolder(options.env.STATE_TEST_DIR)
          : undefined,
        options.leftoverOwner ?? process.getuid?.(),
      ),
      options,
    ),
  );
  for (const problem of problems) options.report(problem);
  return testRunResult(code, child.signalCode, problems.length);
}

async function runTestEntry(rawArgs: readonly string[]): Promise<number> {
  const cwd = process.cwd();
  const args = [
    ...rawArgs,
    ...hostedCheckReportArgs(process.env, cwd, rawArgs),
  ];
  const result = await runTests(args, {
    cwd,
    env: process.env,
    leftoverFolders: leftoverFolders(process.env),
    strict: process.env.CI === "true",
    report: (line) => process.stderr.write(`${line}\n`),
  });
  if (result.signalCode !== null) process.kill(process.pid, result.signalCode);
  return result.exitCode;
}

if (import.meta.main)
  await runEntry(
    {
      check: "test-run",
      repair:
        "run bun run test again from the repository root; if the same error returns, run bun run check:toolchain and apply the repair it names.",
    },
    () => runTestEntry(process.argv.slice(2)),
  );
