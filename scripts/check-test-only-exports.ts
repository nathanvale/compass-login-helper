import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runEntry } from "./refusal-entry.ts";

type Env = Readonly<Record<string, string | undefined>>;

export type Finished = {
  readonly stderr: string;
  readonly code: number;
};

export type TestOnlyExport = {
  readonly path: string;
  readonly export: string;
};

export type TestOnlyExportsChange = {
  readonly added: readonly TestOnlyExport[];
  readonly gone: readonly TestOnlyExport[];
};

type Read<T> =
  | { readonly kind: "read"; readonly value: T }
  | { readonly kind: "refused"; readonly reason: string };

const check = "quality:fallow:test-only-exports";
const recordHits = "quality:fallow:record-hits";
export const testOnlyExportsFile =
  "recorded-hits/fallow-test-only-exports.json";
const templateRecordFile = ".template.json";
const frontDoorPackage = /^packages\/[a-z0-9][a-z0-9._-]*$/u;
const templatePackages = new Set([
  "packages/test-support",
  "packages/repository-checks",
]);
const usage = `Usage: bun run ${check} [--record]\n`;
const about =
  "Exports in src/ that no production code reaches (only tests use them, or nothing does), recorded when the template added Fallow's production pass to check:static. The pass fails on a new one and on a listed one it no longer finds. Remove an entry in the change that fixes it.";
// Platform: Fallow 3.52 --production leaves test files out of the graph, so an
// export that only a test imports is an unused export or type, as is one
// nothing imports. Type-aware
// evidence is off: it reads tsconfig projects that hold the tests, and a
// generated repository's "require complete" gate fails on that partial run.
const fallowArguments = [
  "dead-code",
  "--production",
  "--unused-exports",
  "--unused-types",
  "--no-type-aware",
  "--format",
  "json",
  "--quiet",
] as const;
const fallowTimeoutMilliseconds = 60_000;
const fallowOutputBytes = 16 * 1024 * 1024;

const keyOf = (found: TestOnlyExport) =>
  JSON.stringify([found.path, found.export]);

const codeUnitOrder = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

function byPathThenExport(a: TestOnlyExport, b: TestOnlyExport): number {
  return a.path === b.path
    ? codeUnitOrder(a.export, b.export)
    : codeUnitOrder(a.path, b.path);
}

export function judgeTestOnlyExports(
  found: readonly TestOnlyExport[],
  recorded: readonly TestOnlyExport[],
): TestOnlyExportsChange {
  const foundKeys = new Set(found.map(keyOf));
  const recordedKeys = new Set(recorded.map(keyOf));
  return {
    added: found.filter((entry) => !recordedKeys.has(keyOf(entry))),
    gone: recorded.filter((entry) => !foundKeys.has(keyOf(entry))),
  };
}

export function refusalLines(change: TestOnlyExportsChange): string[] {
  return [
    ...change.added.map(
      (entry) =>
        `${check}: export ${entry.export} in ${entry.path}: no production code reaches it. Repair: use it from production code, move it into the test, or delete it, then run bun run ${check} again.`,
    ),
    ...change.gone.map(
      (entry) =>
        `${check}: ${testOnlyExportsFile} records export ${entry.export} in ${entry.path}, which Fallow's production pass no longer reports. Repair: remove that entry from ${testOnlyExportsFile}, then run bun run ${check} again.`,
    ),
  ];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const onePackageFolder = (root: string): Read<string> =>
  existsSync(join(root, "src"))
    ? { kind: "read", value: "src/" }
    : {
        kind: "refused",
        reason: `src/ does not exist, so the pass would judge nothing. Repair: restore src/, or record the Workspace layout Bootstrap wrote in ${templateRecordFile}, {"kind": "workspace", "frontDoorPackage": "packages/NAME"}, then run bun run ${check} again.`,
      };

function sourceFolderOf(root: string): Read<string> {
  const path = join(root, templateRecordFile);
  const refused = (cause: string): Read<string> => ({
    kind: "refused",
    reason: `${templateRecordFile} ${cause}, so the pass cannot tell which src/ folder to judge. Repair: restore the layout Bootstrap wrote, {"kind": "workspace", "frontDoorPackage": "packages/NAME"}, or remove the layout field for one package, then run bun run ${check} again.`,
  });
  if (!existsSync(path)) return onePackageFolder(root);
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return refused("is not JSON");
  }
  if (!isRecord(record)) return refused("is not a JSON object");
  const layout = record.layout;
  if (layout === undefined) return onePackageFolder(root);
  if (
    !isRecord(layout) ||
    layout.kind !== "workspace" ||
    typeof layout.frontDoorPackage !== "string" ||
    !frontDoorPackage.test(layout.frontDoorPackage) ||
    templatePackages.has(layout.frontDoorPackage)
  )
    return refused("has a layout that names no Front door package");
  const folder = layout.frontDoorPackage;
  if (!existsSync(join(root, folder, "src")))
    return {
      kind: "refused",
      reason: `${templateRecordFile} names Front door package ${folder}, but ${folder}/src/ does not exist, so the pass would judge nothing. Repair: restore ${folder}/src/, or set the layout's frontDoorPackage to the package that holds the front door's source, then run bun run ${check} again.`,
    };
  return { kind: "read", value: `${folder}/src/` };
}

function fallowFindings(
  stdout: string,
  sourceFolder: string,
): Read<TestOnlyExport[]> {
  const refused = (detail: string): Read<TestOnlyExport[]> => ({
    kind: "refused",
    reason: `Fallow's production pass printed ${detail}, not a dead-code report with unused_exports and unused_types.`,
  });
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return refused("text that is not JSON");
  }
  if (!isRecord(report)) return refused("JSON that is not an object");
  const found: TestOnlyExport[] = [];
  for (const field of ["unused_exports", "unused_types"]) {
    const entries = report[field];
    if (!Array.isArray(entries)) return refused(`no ${field} array`);
    for (const entry of entries) {
      if (
        !isRecord(entry) ||
        typeof entry.path !== "string" ||
        typeof entry.export_name !== "string"
      )
        return refused(`a ${field} entry without path and export_name`);
      if (entry.path.startsWith(sourceFolder))
        found.push({ path: entry.path, export: entry.export_name });
    }
  }
  return { kind: "read", value: found.sort(byPathThenExport) };
}

function recordedExports(root: string): Read<TestOnlyExport[]> {
  const path = join(root, testOnlyExportsFile);
  const refused = (cause: string): Read<TestOnlyExport[]> => ({
    kind: "refused",
    reason: `${testOnlyExportsFile} ${cause}. Repair: run bun run ${recordHits} to record the current test-only exports, then run bun run ${check} again.`,
  });
  if (!existsSync(path)) return refused("is missing");
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return refused("is not JSON");
  }
  const hits = isRecord(list) ? list.hits : undefined;
  if (!Array.isArray(hits))
    return refused('is not { "hits": [{ "path", "export" }] }');
  const recorded: TestOnlyExport[] = [];
  for (const hit of hits) {
    if (
      !isRecord(hit) ||
      typeof hit.path !== "string" ||
      typeof hit.export !== "string"
    )
      return refused('holds a hit without string "path" and "export"');
    recorded.push({ path: hit.path, export: hit.export });
  }
  return { kind: "read", value: recorded };
}

function runFallow(
  root: string,
  sourceFolder: string,
  env: Env,
): Read<TestOnlyExport[]> {
  const fallow = join(root, "node_modules/.bin/fallow");
  if (!existsSync(fallow))
    return {
      kind: "refused",
      reason: `${fallow} is missing. Repair: run bun install --frozen-lockfile, then run bun run ${check} again.`,
    };
  const result = Bun.spawnSync([fallow, ...fallowArguments], {
    cwd: root,
    env: { ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: fallowTimeoutMilliseconds,
    killSignal: "SIGKILL",
    maxBuffer: fallowOutputBytes,
  });
  if (result.exitedDueToTimeout)
    return {
      kind: "refused",
      reason: `fallow dead-code --production did not finish within ${fallowTimeoutMilliseconds} ms. Repair: run fallow ${fallowArguments.join(" ")} by hand to see where it waits, then run bun run ${check} again.`,
    };
  if (result.exitCode !== 0 && result.exitCode !== 1)
    return {
      kind: "refused",
      reason: `fallow dead-code --production exited ${String(result.exitCode)}: ${result.stderr.toString().trim()} Repair: run fallow ${fallowArguments.join(" ")} by hand, fix what it names, then run bun run ${check} again.`,
    };
  const read = fallowFindings(result.stdout.toString(), sourceFolder);
  return read.kind === "read"
    ? read
    : {
        kind: "refused",
        reason: `${read.reason} Repair: run fallow ${fallowArguments.join(" ")} by hand, then run bun run ${check} again.`,
      };
}

function refusal(reason: string): Finished {
  return { stderr: `${check}: ${reason}\n`, code: 2 };
}

function record(root: string, found: readonly TestOnlyExport[]): Finished {
  const hits = found.map((entry) => ({
    path: entry.path,
    export: entry.export,
  }));
  writeFileSync(
    join(root, testOnlyExportsFile),
    `${JSON.stringify({ about, hits }, null, 2)}\n`,
  );
  return { stderr: "", code: 0 };
}

export function runTestOnlyExportsCheck(
  args: readonly string[],
  root: string,
  env: Env = process.env,
): Finished {
  const recording = args.length === 1 && args[0] === "--record";
  if (args.length > 0 && !recording) return { stderr: usage, code: 2 };
  const sourceFolder = sourceFolderOf(root);
  if (sourceFolder.kind === "refused") return refusal(sourceFolder.reason);
  const found = runFallow(root, sourceFolder.value, env);
  if (found.kind === "refused") return refusal(found.reason);
  if (recording) return record(root, found.value);
  const recorded = recordedExports(root);
  if (recorded.kind === "refused") return refusal(recorded.reason);
  const lines = refusalLines(judgeTestOnlyExports(found.value, recorded.value));
  return lines.length === 0
    ? { stderr: "", code: 0 }
    : { stderr: `${lines.join("\n")}\n`, code: 1 };
}

if (import.meta.main)
  await runEntry(
    {
      check,
      repair: `resolve the Fallow or file error the message names, then run bun run ${check} again from the repository root.`,
      exitCode: 2,
    },
    () => {
      const { stderr, code } = runTestOnlyExportsCheck(
        process.argv.slice(2),
        process.cwd(),
      );
      process.stderr.write(stderr);
      return code;
    },
  );
