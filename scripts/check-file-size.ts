import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { get_encoding } from "tiktoken";
import { stagedEnvironment } from "./git-environment.ts";
import { recordedHitsFile as namesRecordedHitsFile } from "./glossary.ts";
import { type EntryRefusal, refusalOf, runEntry } from "./refusal-entry.ts";

export const fileSizeLimit = 5_000;
const limit = fileSizeLimit;
const check = "check:file-size";
const gitTimeout = 4_000;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const fileSizeRecordedHitsFile = "recorded-hits/file-size.json";
const recordedHitsFile = fileSizeRecordedHitsFile;
type RecordedHit =
  | { readonly lifetime: "standing"; readonly reason: string }
  | {
      readonly lifetime: "temporary";
      readonly reason: string;
      readonly tokens: number;
    };
type RecordedHits = ReadonlyMap<string, RecordedHit>;

function objectFields(value: unknown): Map<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(
      `${recordedHitsFile} must contain an object keyed by path.`,
    );
  return new Map(Object.entries(value));
}

function readRecordedHit(path: string, record: unknown): RecordedHit {
  const fields = objectFields(record);
  const lifetime = fields.get("lifetime");
  const reason = fields.get("reason");
  const tokens = fields.get("tokens");
  if (
    (lifetime !== "standing" && lifetime !== "temporary") ||
    typeof reason !== "string" ||
    reason.trim() === ""
  )
    throw new Error(
      `${recordedHitsFile}: ${JSON.stringify(path)} needs a standing or temporary lifetime and a reason.`,
    );
  if (lifetime === "standing") {
    if (fields.has("tokens"))
      throw new Error(
        `${recordedHitsFile}: ${JSON.stringify(path)} is a standing recorded hit and must not carry a "tokens" field. Repair: remove "tokens" from ${JSON.stringify(path)} in ${recordedHitsFile}.`,
      );
    return { lifetime, reason };
  }
  if (
    typeof tokens !== "number" ||
    !Number.isSafeInteger(tokens) ||
    tokens <= limit
  )
    throw new Error(
      `${recordedHitsFile}: ${JSON.stringify(path)} is a temporary recorded hit and needs a "tokens" field above ${limit}. Repair: add "tokens" with the file's recorded token count to ${recordedHitsFile}.`,
    );
  return { lifetime, reason, tokens };
}

function readRecordedHits(bytes: Uint8Array | undefined): RecordedHits {
  if (bytes === undefined)
    throw new Error(`${recordedHitsFile} is missing from the staged files.`);
  const records: unknown = JSON.parse(decoder.decode(bytes));
  const hits = new Map<string, RecordedHit>();
  for (const [path, record] of objectFields(records)) {
    if (excluded(path))
      throw new Error(
        `${recordedHitsFile} names excluded path ${JSON.stringify(path)}. Remove its entry.`,
      );
    hits.set(path, readRecordedHit(path, record));
  }
  return hits;
}

const generatedHooks = new Set([
  ".claude/hooks/fallow-gate.sh",
  ".codex/hooks/fallow-gate.sh",
]);

function excluded(path: string): boolean {
  return (
    basename(path) === "bun.lock" ||
    path === "CHANGELOG.md" ||
    path === namesRecordedHitsFile ||
    generatedHooks.has(path) ||
    path.split("/").slice(0, -1).includes("vendor")
  );
}

function git(
  root: string,
  args: readonly string[],
  stdin?: Uint8Array,
  env: Readonly<Record<string, string | undefined>> = stagedEnvironment(
    root,
    process.env,
  ),
): Uint8Array {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: gitTimeout,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout)
    throw new Error(`git ${args.join(" ")} timed out after ${gitTimeout} ms.`);
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`,
    );
  return result.stdout;
}

function gitFieldsWithEnv(
  root: string,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): string[] {
  const fields = decoder.decode(git(root, args, undefined, env)).split("\0");
  fields.pop();
  return fields;
}

function gitFields(root: string, ...args: string[]): string[] {
  return gitFieldsWithEnv(root, args);
}

type ReadBytes = () => Uint8Array | undefined;
type Files = Map<string, ReadBytes | undefined>;

function workingBytes(file: string): Uint8Array | undefined {
  try {
    if (lstatSync(file).isFile() && realpathSync(file) === file)
      return readFileSync(file);
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  return undefined;
}

function workingFiles(root: string): Files {
  return new Map(
    gitFields(root, "ls-files", "--cached", "--deduplicate", "-z").map(
      (path) => [path, () => workingBytes(join(root, path))],
    ),
  );
}

function stagedEntries(root: string): Map<string, string | undefined> {
  const fields = gitFields(
    root,
    "diff",
    "--cached",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "--ita-invisible-in-index",
    "-z",
    "--",
  );
  const entries = new Map<string, string | undefined>();
  for (let index = 0; index < fields.length; index += 2) {
    const [, mode, , object] = fields[index]?.split(" ") ?? [];
    const path = fields[index + 1];
    if (path === undefined || object === undefined)
      throw new Error("git diff returned an incomplete staged file record.");
    if (excluded(path)) continue;
    const regular = mode === "100644" || mode === "100755";
    entries.set(path, regular ? object : undefined);
  }
  return entries;
}

function batchBlobSize(header: string, object: string): number {
  if (header === `${object} missing`)
    throw new Error(`git cat-file could not read staged blob ${object}.`);
  const match = /^([0-9a-f]+) blob (0|[1-9][0-9]*)$/.exec(header);
  const size = Number(match?.[2]);
  if (match?.[1] !== object || !Number.isSafeInteger(size))
    throw new Error(`git cat-file returned an invalid header for ${object}.`);
  return size;
}

function stagedBlobs(
  root: string,
  objects: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
) {
  const blobs = new Map<string, Uint8Array>();
  if (objects.length === 0) return blobs;
  if (objects.some((object) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(object)))
    throw new Error("git diff returned an invalid staged blob ID.");
  const input = new TextEncoder().encode(`${objects.join("\n")}\n`);
  const output = git(
    root,
    ["--no-replace-objects", "cat-file", "--batch"],
    input,
    env,
  );
  const lineFeed = 10;
  let offset = 0;
  for (const object of objects) {
    const headerEnd = output.indexOf(lineFeed, offset);
    if (headerEnd < 0)
      throw new Error(
        `git cat-file returned an incomplete header for ${object}.`,
      );
    const size = batchBlobSize(
      decoder.decode(output.subarray(offset, headerEnd)),
      object,
    );
    const start = headerEnd + 1;
    const end = start + size;
    if (output[end] !== lineFeed)
      throw new Error(
        `git cat-file returned an incomplete payload for ${object}.`,
      );
    blobs.set(object, output.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== output.length)
    throw new Error("git cat-file returned extra staged blob data.");
  return blobs;
}

function stagedScanInputs(root: string) {
  const entries = stagedEntries(root);
  const policy = decoder
    .decode(git(root, ["rev-parse", "--verify", `:${recordedHitsFile}`]))
    .trim();
  const objects = new Set(
    [...entries.values()].filter((object) => object !== undefined),
  );
  objects.add(policy);
  const blobs = stagedBlobs(root, [...objects]);
  const files: Files = new Map(
    [...entries].map(([path, object]) => [
      path,
      object === undefined ? undefined : () => blobs.get(object),
    ]),
  );
  return { files, recordedHits: readRecordedHits(blobs.get(policy)) };
}

function workingScanInputs(root: string) {
  return {
    files: workingFiles(root),
    recordedHits: readRecordedHits(readFileSync(join(root, recordedHitsFile))),
  };
}

function textOf(bytes: Uint8Array | undefined): string | undefined {
  if (bytes === undefined || bytes.includes(0)) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

function tokenCount(
  read: ReadBytes | undefined,
  encoding: ReturnType<typeof get_encoding>,
) {
  const text = textOf(read?.());
  return text === undefined ? undefined : encoding.encode_ordinary(text).length;
}

type Verdict = { kind: "record" | "problem"; message: string };

function verdict(
  path: string,
  count: number | undefined,
  hit: RecordedHit | undefined,
): Verdict | undefined {
  const label = JSON.stringify(path);
  const oversized = count !== undefined && count > limit;
  if (hit?.lifetime === "temporary" && !oversized)
    return {
      kind: "problem",
      message: `${label}: stale temporary recorded hit (${count === undefined ? "no tracked UTF-8 text" : `${count} tokens`}, limit ${limit}). Repair: remove its entry from ${recordedHitsFile}.`,
    };
  if (count === undefined) return undefined;
  if (hit !== undefined) {
    if (hit.lifetime === "temporary" && count > hit.tokens)
      return {
        kind: "problem",
        message: `${label}: ${count} tokens exceeds its recorded ${hit.tokens}-token cap. Repair: shorten or split the file to ${hit.tokens} tokens or fewer.`,
      };
    return {
      kind: "record",
      message: `${label}: ${count} tokens (limit ${limit}), ${hit.lifetime} recorded hit. ${hit.reason}`,
    };
  }
  if (oversized)
    return {
      kind: "problem",
      message: `${label}: ${count} tokens exceeds the ${limit}-token limit. Repair: shorten or split the file.`,
    };
  return undefined;
}

function scan(files: Files, recordedHits: RecordedHits, staged: boolean) {
  const notices: Record<Verdict["kind"], string[]> = {
    record: [],
    problem: [],
  };
  let examined = 0;
  const encoding = get_encoding("o200k_base");
  try {
    for (const [path, read] of files) {
      if (excluded(path)) continue;
      const count = tokenCount(read, encoding);
      if (count !== undefined) examined += 1;
      const notice = verdict(path, count, recordedHits.get(path));
      if (notice !== undefined) notices[notice.kind].push(notice.message);
    }
  } finally {
    encoding.free();
  }
  if (examined === 0 && !staged)
    notices.problem.push(
      "no tracked UTF-8 text files to scan. Repair: run the gate in a populated template checkout.",
    );
  return {
    stdout: [
      `${check}: scanned ${examined} ${staged ? "staged" : "tracked"} UTF-8 text files (limit ${limit} tokens).`,
      ...notices.record,
      "",
    ].join("\n"),
    stderr: notices.problem.map((problem) => `${check}: ${problem}\n`).join(""),
    code: notices.problem.length === 0 ? 0 : 1,
  };
}

const fileSizeRefusal: EntryRefusal = {
  check,
  repair: "resolve the Git or filesystem error and run the gate again.",
  exitCode: 2,
};

export function runFileSizeCheck(args: readonly string[], root: string) {
  const [option, ...rest] = args;
  const staged = option === "--staged";
  if (args.length > 0 && (!staged || rest.length > 0))
    return {
      stdout: "",
      stderr: `Usage: bun run ${check} [--staged]\n`,
      code: 2,
    };

  try {
    const tree = realpathSync(root);
    const { files, recordedHits } = staged
      ? stagedScanInputs(tree)
      : workingScanInputs(tree);
    if (!staged) {
      for (const [path, hit] of recordedHits)
        if (hit.lifetime === "temporary" && !files.has(path))
          files.set(path, undefined);
    }
    return scan(files, recordedHits, staged);
  } catch (error) {
    return {
      stdout: "",
      stderr: `${refusalOf(error, fileSizeRefusal)}\n`,
      code: 2,
    };
  }
}

function commitBlobEntries(
  root: string,
  commit: string,
  path?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Map<string, string> {
  const args =
    path === undefined
      ? ["--literal-pathspecs", "ls-tree", "-r", "-z", commit]
      : ["--literal-pathspecs", "ls-tree", "-r", "-z", commit, "--", path];
  const entries = new Map<string, string>();
  for (const record of gitFieldsWithEnv(root, args, env)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, object] = record.slice(0, tab).split(" ");
    const entryPath = record.slice(tab + 1);
    if (
      type !== "blob" ||
      (mode !== "100644" && mode !== "100755") ||
      object === undefined
    )
      continue;
    if (path !== undefined && entryPath !== path) continue;
    if (excluded(entryPath)) continue;
    entries.set(entryPath, object);
  }
  return entries;
}

export function fileTokenCount(bytes: Uint8Array): number | undefined {
  const encoding = get_encoding("o200k_base");
  try {
    return tokenCount(() => bytes, encoding);
  } finally {
    encoding.free();
  }
}

export function fileTokensAtCommit(
  root: string,
  commit: string,
  path: string,
): number | undefined {
  const tree = realpathSync(root);
  const object = commitBlobEntries(tree, commit, path).get(path);
  if (object === undefined) return undefined;
  const blobs = stagedBlobs(tree, [object]);
  const encoding = get_encoding("o200k_base");
  try {
    return tokenCount(() => blobs.get(object), encoding);
  } finally {
    encoding.free();
  }
}

export function fileSizeHitsAtCommit(
  root: string,
  commit: string,
  env?: Readonly<Record<string, string | undefined>>,
): Map<string, number> {
  const tree = realpathSync(root);
  const entries = commitBlobEntries(tree, commit, undefined, env);
  const blobs = stagedBlobs(tree, [...new Set(entries.values())], env);
  const oversized = new Map<string, number>();
  const encoding = get_encoding("o200k_base");
  try {
    for (const [path, object] of entries) {
      const count = tokenCount(() => blobs.get(object), encoding);
      if (count !== undefined && count > limit) oversized.set(path, count);
    }
  } finally {
    encoding.free();
  }
  return oversized;
}

if (import.meta.main)
  await runEntry(fileSizeRefusal, () => {
    const { stdout, stderr, code } = runFileSizeCheck(
      process.argv.slice(2),
      join(import.meta.dir, ".."),
    );
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    return code;
  });
