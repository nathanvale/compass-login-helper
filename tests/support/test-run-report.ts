import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export type SkippedTest = {
  readonly title: string;
  readonly reason: string | undefined;
};

export type ReportedFile = {
  readonly file: string;
  readonly tests: number;
  readonly skips: readonly SkippedTest[];
  readonly todos: readonly SkippedTest[];
};

export type TestRunReport =
  | {
      readonly kind: "read";
      readonly tests: number;
      readonly failures: number;
      readonly files: readonly ReportedFile[];
    }
  | { readonly kind: "unreadable" };

export type OutputFailure = {
  readonly kind: "unrelayed";
  readonly cause: string;
};

export type BunSummary =
  | { readonly kind: "read"; readonly files: number }
  | { readonly kind: "unreadable" }
  | { readonly kind: "cut short" }
  | OutputFailure;

const rootPattern =
  /^(?:<\?xml\b[^>]*\?>\s*)?<testsuites\b([^>]*)>([\s\S]*)<\/testsuites>$/;
const tagPattern = /<(\/?)(testsuite|testcase|skipped)\b([^>]*?)(\/?)>/g;
const skipReasonPattern = /\[skip: ([^\]]*\S[^\]]*)\]$/;
const entities: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decoded(text: string): string {
  return text.replace(
    /&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,
    (whole, hex?: string, decimal?: string, name?: string) => {
      if (hex !== undefined) return String.fromCodePoint(parseInt(hex, 16));
      if (decimal !== undefined) return String.fromCodePoint(Number(decimal));
      return entities[name?.toLowerCase() ?? ""] ?? whole;
    },
  );
}

function attribute(attributes: string, name: string): string | undefined {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1];
  return value === undefined ? undefined : decoded(value);
}

function count(attributes: string, name: string): number {
  return Number(new RegExp(`\\s${name}="(\\d+)"`).exec(attributes)?.[1]);
}

type OpenFile = {
  file: string;
  tests: number;
  skips: SkippedTest[];
  todos: SkippedTest[];
};
type OpenTest = { name: string; skip: "skip" | "todo" | undefined };

function skippedTest(suites: readonly string[], name: string): SkippedTest {
  const path = [...suites, name];
  const reason = path
    .toReversed()
    .map((title) => skipReasonPattern.exec(title)?.[1])
    .find((found) => found !== undefined);
  return { title: path.join(" > "), reason };
}

class ReportReader {
  readonly files: OpenFile[] = [];
  readonly suites: string[] = [];
  open: OpenTest | undefined;
  balanced = true;

  tag(closing: boolean, name: string, attributes: string, alone: boolean) {
    if (name === "skipped") this.skip(attributes, closing);
    else if (closing) this.close(name);
    else if (name === "testsuite") this.suite(attributes);
    else this.test(attributes, alone);
  }

  skip(attributes: string, closing: boolean) {
    if (this.open === undefined || closing) return;
    const message = attribute(attributes, "message");
    this.open.skip = message === "TODO" ? "todo" : "skip";
  }

  close(name: string) {
    if (name === "testsuite") this.balanced &&= this.suites.pop() !== undefined;
    else if (this.open === undefined) this.balanced = false;
    else this.closeTest();
  }

  ended(): boolean {
    return this.balanced && this.suites.length === 0 && this.open === undefined;
  }

  test(attributes: string, alone: boolean) {
    if (this.open !== undefined) this.balanced = false;
    this.open = { name: attribute(attributes, "name") ?? "", skip: undefined };
    if (alone) this.closeTest();
  }

  suite(attributes: string) {
    const name = attribute(attributes, "name") ?? "";
    if (this.suites.length === 0)
      this.files.push({
        file: attribute(attributes, "file") ?? name,
        tests: 0,
        skips: [],
        todos: [],
      });
    this.suites.push(name);
  }

  closeTest() {
    const file = this.files.at(-1);
    const test = this.open;
    this.open = undefined;
    if (file === undefined || test === undefined) return;
    file.tests += 1;
    const skipped = skippedTest(this.suites.slice(1), test.name);
    if (test.skip === "skip") file.skips.push(skipped);
    if (test.skip === "todo") file.todos.push(skipped);
  }
}

// Platform: Bun JUnit reports open with one <testsuites> root holding a <testsuite> per test file; generated repositories carry no XML parser, so this reads only Bun's own element shapes.
export function readTestRunReport(text: string): TestRunReport {
  const root = rootPattern.exec(text.trim());
  const tests = count(root?.[1] ?? "", "tests");
  const failures = count(root?.[1] ?? "", "failures");
  if (!Number.isSafeInteger(tests) || !Number.isSafeInteger(failures))
    return { kind: "unreadable" };
  const reader = new ReportReader();
  for (const [, closing, name, attributes, alone] of (root?.[2] ?? "").matchAll(
    tagPattern,
  ))
    reader.tag(closing === "/", name ?? "", attributes ?? "", alone === "/");
  if (!reader.ended()) return { kind: "unreadable" };
  return { kind: "read", tests, failures, files: reader.files };
}

export function testCountOf(file: ReportedFile): number {
  return file.tests - file.skips.length - file.todos.length;
}

export function readTestRunReportAt(path: string): TestRunReport {
  try {
    return readTestRunReport(readFileSync(path, "utf8"));
  } catch {
    return { kind: "unreadable" };
  }
}

export type UnreadableEntry = {
  readonly kind: "unreadable";
  readonly path: string;
  readonly cause: string;
};

export function reportEntryKind(
  path: string,
): string | UnreadableEntry | undefined {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return { kind: "unreadable", path, cause };
  }
  if (stats === undefined) return undefined;
  if (stats.isFile()) return "regular file";
  if (stats.isSymbolicLink()) return "symbolic link";
  if (stats.isDirectory()) return "directory";
  if (stats.isFIFO()) return "FIFO";
  if (stats.isSocket()) return "socket";
  return "device";
}

const summaryPattern = /^Ran \d+ tests? across (\d+) files?\./;
const heldLimit = 65_536;

// Platform: Bun 1.4.5 ends bun test's standard error with "Ran N tests across M files.", counting every test file it ran; the line is Bun's output, not a contract.
function bunSummaryReader() {
  const decoder = new TextDecoder();
  let held = "";
  let files: number | undefined;
  const line = (raw: string) => {
    const found = summaryPattern.exec(raw.replace(/\r$/, ""))?.[1];
    if (found !== undefined) files = Number(found);
  };
  const take = (text: string) => {
    const lines = (held + text).split("\n");
    held = (lines.pop() ?? "").slice(-heldLimit);
    for (const each of lines) line(each);
  };
  return {
    add: (chunk: Uint8Array) => take(decoder.decode(chunk, { stream: true })),
    summary: (): BunSummary => {
      take(decoder.decode());
      line(held);
      held = "";
      return files !== undefined && Number.isSafeInteger(files)
        ? { kind: "read", files }
        : { kind: "unreadable" };
    },
  };
}

export function passBunOutput(
  stream: ReadableStream<Uint8Array>,
  graceMilliseconds: number,
  write = (chunk: Uint8Array) =>
    new Promise<void>((done, fail) =>
      process.stderr.write(chunk, (error) => (error ? fail(error) : done())),
    ),
): () => Promise<BunSummary> {
  const summary = bunSummaryReader();
  const reader = stream.getReader();
  let failure: OutputFailure | undefined;
  let writing = false;
  const piping = (async () => {
    for (
      let read = await reader.read();
      !read.done;
      read = await reader.read()
    ) {
      summary.add(read.value);
      writing = true;
      await write(read.value);
      writing = false;
    }
  })().catch((error: unknown) => {
    const cause = error instanceof Error ? error.message : String(error);
    failure = { kind: "unrelayed", cause };
  });
  return async () => {
    let late: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<never>((_, ended) => {
      late = setTimeout(
        () => ended(new Error("grace ended")),
        graceMilliseconds,
      );
    });
    await Promise.race([piping, grace])
      .catch(() => undefined)
      .finally(() => clearTimeout(late));
    await reader.cancel().catch(() => undefined);
    const found = failure ?? summary.summary();
    return found.kind === "unreadable" && writing
      ? { kind: "cut short" }
      : found;
  };
}

export type ReadTestRunReport = Extract<TestRunReport, { kind: "read" }>;

export type ShortFileCount = {
  readonly kind: "short";
  readonly ran: number;
  readonly listed: number;
  readonly named: readonly string[];
};

export type UnreadSummary =
  | { readonly kind: "unsummarised" }
  | Extract<BunSummary, { kind: "cut short" }>
  | OutputFailure;

export type FileCount =
  | { readonly kind: "complete" }
  | { readonly kind: "extra"; readonly ran: number; readonly listed: number }
  | UnreadSummary
  | UnreadableEntry
  | ShortFileCount;

export type GivenRun = {
  readonly args: readonly string[];
  readonly cwd: string;
};

const pathArgument = /^(?:\.{1,2})?\//;

export function countFiles(
  report: ReadTestRunReport,
  summary: BunSummary,
  run: GivenRun,
): FileCount {
  if (summary.kind === "unreadable") return { kind: "unsummarised" };
  if (summary.kind !== "read") return summary;
  const listed = new Set(report.files.map(({ file }) => file));
  const missing = summary.files - listed.size;
  if (missing === 0) return { kind: "complete" };
  if (missing < 0)
    return { kind: "extra", ran: summary.files, listed: listed.size };
  const paths = run.args
    .filter((arg) => pathArgument.test(arg))
    .map((arg) => resolve(run.cwd, arg));
  const kinds = paths.map(reportEntryKind);
  const [unreadable] = kinds.flatMap((kind) =>
    typeof kind === "object" ? [kind] : [],
  );
  if (unreadable !== undefined) return unreadable;
  const given = paths
    .filter((_, at) => kinds[at] === "regular file")
    .map((path) => relative(run.cwd, path));
  const named = [...new Set(given)].filter((file) => !listed.has(file));
  return {
    kind: "short",
    ran: summary.files,
    listed: listed.size,
    named: named.length === missing ? named : [],
  };
}

export function skippedTestLines(report: ReadTestRunReport): string[] {
  return report.files.flatMap(({ file, skips, todos }) =>
    [
      ...skips.map((test) => ({ kind: "Skipped", test })),
      ...todos.map((test) => ({ kind: "Todo", test })),
    ].map(
      ({ kind, test }) =>
        `${kind}: ${file}: ${test.title} (reason: ${test.reason ?? "none given"})`,
    ),
  );
}

export function shortReportRefusal(
  path: string,
  { ran, listed, named }: ShortFileCount,
): string {
  return `bun test exited 0 and ran ${ran} test file(s), but its JUnit report at ${path} lists ${listed}, so ${named.length === 0 ? `${ran - listed} test file(s) ran no test, and bun test names none of them. Repair: run bun test <file> on each test file to find each one with no test, add a test to it or delete it, then run the tests again.` : `these test file(s) ran no test:\n${named.map((file) => `  ${file}`).join("\n")}\nRepair: add a test to each file named above or delete it, then run bun test <file> on it again.`}`;
}

export function missingSummaryRefusal(found: UnreadSummary): string {
  return `bun test exited 0 but ${found.kind === "unrelayed" ? `the test run failed to relay its standard error (${found.cause}), so it read no` : "printed no"} "Ran N tests across M files." summary line, so the test run cannot show that every test file it ran holds a test. Repair: ${found.kind === "unrelayed" ? "keep the test run's standard error open until it ends (do not close the pipe or terminal it writes to), then run the tests again." : "make sure no test or code under test calls process.exit or writes over standard error, then run the tests again; if Bun changed its summary line, update bunSummaryReader in test-run-report.ts."}`;
}

export const reportRefusals = {
  missing: (path: string) =>
    `bun test exited 0 but wrote no JUnit report at ${path}, so either the test run stopped before its end and later tests never ran (a test or the code under test called process.exit), or the run held no test (an empty test file or --shard). Repair: replace each process.exit call the tests reach with process.exitCode, or inject the exit so a test can replace it (run each test file alone with bun test; the one that prints no summary holds the call), or add a test; then run the tests again.`,
  unparseable: (path: string) =>
    `bun test exited 0 but its JUnit report at ${path} is not a complete <testsuites> report with tests and failures counts, so the test run cannot show that it reached its end. Repair: make sure no test or code under test writes to that path or calls process.exit, then run the tests again.`,
  special: (path: string, kind: string) =>
    `The JUnit report path ${path} holds a ${kind}, not a regular file, so the test run left it untouched and cannot read a report there. Repair: give --reporter-outfile a path that is free or holds a regular file, make sure no test or code under test creates anything at that path, then run the tests again.`,
  malformed: () =>
    `--reporter-outfile gives bun test no report path (its value is empty, missing or another option), so the test run cannot check a report. Repair: give the path in the same argument, as --reporter-outfile=<path>, then run the tests again.`,
  empty: (path: string) =>
    `bun test exited 0 but its JUnit report at ${path} counts 0 tests, so the test run proved nothing. Repair: give the run at least one test, then run the tests again.`,
  failed: (path: string, failures: number) =>
    `bun test exited 0 but its JUnit report at ${path} counts ${failures} failure(s), so the exit code hid failed tests. Repair: find what set the exit code to 0 after a failure (process.exit(0) or process.exitCode = 0 in a test, a hook or the code under test), remove it, then run the tests again.`,
  short: shortReportRefusal,
  extra: (path: string, ran: number, listed: number) =>
    `bun test exited 0 and ran ${ran} test file(s), but its JUnit report at ${path} lists ${listed}, more than it ran. Repair: make sure nothing else writes to that path, then run the tests again.`,
  unreadable: ({ path, cause }: UnreadableEntry) =>
    `The test run cannot read ${path} (${cause}), so it cannot check the run. Repair: make it and its folders readable, then run the tests again.`,
  unsummarised: missingSummaryRefusal,
};

const outfilePattern = /^--reporter-outfile(?:=([\s\S]*))?$/;
export function outfileOf(args: readonly string[]): string | undefined {
  const at = args.findLastIndex((arg) => outfilePattern.test(arg));
  if (at < 0) return undefined;
  const next = args[at + 1] ?? "";
  const inline = outfilePattern.exec(args[at] ?? "")?.[1];
  return inline ?? (next.startsWith("-") ? "" : next);
}

export const hostedCheckTestResultsFolder = ".test-results";

export function hostedCheckReportArgs(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  existingArgs: readonly string[] = [],
): string[] {
  if (env.CI !== "true" || outfileOf(existingArgs) !== undefined) return [];
  const folder = join(cwd, hostedCheckTestResultsFolder);
  mkdirSync(folder, { recursive: true });
  return [
    "--reporter=junit",
    `--reporter-outfile=${join(folder, "junit.xml")}`,
  ];
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
function testRunSection(cwd: string): {
  section?: unknown;
  value?: unknown;
  refusal?: string;
} {
  const path = join(cwd, "package.json");
  if (!existsSync(path)) return {};
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return {
      refusal: `package.json could not be read (${messageOf(error)}), so the test run cannot read its testRun setting. Repair: make package.json a readable file, then run the tests again.`,
    };
  }
  try {
    const manifest: unknown = JSON.parse(text);
    const section: unknown = Reflect.get(Object(manifest), "testRun");
    const fields =
      typeof section === "object" &&
      section !== null &&
      !Array.isArray(section);
    const value: unknown = fields
      ? Reflect.get(section, "testTimeoutMilliseconds")
      : null;
    return { section, value };
  } catch (error) {
    return {
      refusal: `package.json is not valid JSON (${messageOf(error)}), so the test run cannot read its testRun setting. Repair: fix the JSON syntax in package.json, then run the tests again.`,
    };
  }
}
export function testTimeoutArgs(args: readonly string[], cwd: string) {
  if (args.some((arg) => /^--timeout(?:=|$)/.test(arg))) return { args: [] };
  const { section, value, refusal } = testRunSection(cwd);
  if (section === undefined) return { args: [], refusal };
  if (value === undefined) return { args: [] };
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    return { args: [`--timeout=${value}`] };
  return {
    args: [],
    refusal: `package.json testRun is ${JSON.stringify(section)}, which gives no testTimeoutMilliseconds that is a whole number of milliseconds above 0, so the test run cannot give bun test its per-test timeout. Repair: write "testRun": { "testTimeoutMilliseconds": 15000 } with a whole number above 0, or remove it to keep Bun's own default, then run the tests again.`,
  };
}
