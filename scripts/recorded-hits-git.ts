export type GitReadResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "error"; readonly message: string };

type GitRunBytes = {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
};

const GIT_TIMEOUT_MS = 15_000;
const GIT_LOCATION_VARIABLES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
  "GIT_QUARANTINE_PATH",
]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function decodeUtf8(
  bytes: Uint8Array,
  where: string,
  repair: string,
): GitReadResult<string> {
  try {
    return { kind: "ok", value: UTF8_DECODER.decode(bytes) };
  } catch (error) {
    return {
      kind: "error",
      message: `${where} is not valid UTF-8: ${error instanceof Error ? error.message : String(error)}. Repair: ${repair}, then run this check again.`,
    };
  }
}

function runGitBytes(
  root: string,
  args: readonly string[],
): GitReadResult<GitRunBytes> {
  const env: Record<string, string | undefined> = {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  for (const [key, value] of Object.entries(process.env)) {
    if (!GIT_LOCATION_VARIABLES.has(key) && !Object.hasOwn(env, key)) {
      env[key] = value;
    }
  }
  const run = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (run.exitedDueToTimeout) {
    return {
      kind: "error",
      message: `git ${args.join(" ")} did not finish within ${GIT_TIMEOUT_MS} ms. Repair: resolve the git lock or slow disk, then run this check again.`,
    };
  }
  return {
    kind: "ok",
    value: {
      exitCode: run.exitCode,
      stdout: run.stdout,
      stderr: run.stderr.toString(),
    },
  };
}

export function resolveCommit(
  root: string,
  revision: string,
): GitReadResult<string> {
  const run = runGitBytes(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${revision}^{commit}`,
  ]);
  if (run.kind === "error") return run;
  if (run.value.exitCode !== 0) {
    return {
      kind: "error",
      message: `git cannot resolve commit ${revision}: ${run.value.stderr.trim() || `exit ${run.value.exitCode}`}. Repair: fetch ${revision} with full history, then run this check again.`,
    };
  }
  const decoded = decodeUtf8(
    run.value.stdout,
    `git rev-parse output for ${revision}`,
    `fetch ${revision} with full history`,
  );
  if (decoded.kind === "error") return decoded;
  return { kind: "ok", value: decoded.value.trim() };
}

export function readCommittedFile(
  root: string,
  revision: string,
  file: string,
): GitReadResult<string | undefined> {
  const listed = runGitBytes(root, ["ls-tree", revision, "--", file]);
  if (listed.kind === "error") return listed;
  if (listed.value.exitCode === 0 && listed.value.stdout.length === 0) {
    return { kind: "ok", value: undefined };
  }
  const shown = runGitBytes(root, ["show", `${revision}:${file}`]);
  if (shown.kind === "error") return shown;
  if (listed.value.exitCode !== 0 || shown.value.exitCode !== 0) {
    const reason = [listed.value.stderr.trim(), shown.value.stderr.trim()]
      .filter(Boolean)
      .join(" ");
    return {
      kind: "error",
      message: `git cannot read ${file} at ${revision}: ${reason || `exit ${shown.value.exitCode}`}. Repair: run git fsck, or fetch ${revision} with full history, then run this check again.`,
    };
  }
  return decodeUtf8(
    shown.value.stdout,
    `${file} at ${revision}`,
    `commit ${file} as valid UTF-8`,
  );
}

export function readCommittedWithFallback(
  root: string,
  revision: string,
  file: string,
  legacyFile?: string,
): GitReadResult<string | undefined> {
  const primary = readCommittedFile(root, revision, file);
  if (primary.kind === "error" || primary.value !== undefined) return primary;
  if (legacyFile === undefined) return { kind: "ok", value: undefined };
  return readCommittedFile(root, revision, legacyFile);
}

export function readRenames(
  root: string,
  baseSha: string,
  headSha: string,
): GitReadResult<ReadonlyMap<string, string>> {
  const run = runGitBytes(root, [
    "diff",
    "--find-renames",
    "--diff-filter=R",
    "--name-status",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "-z",
    baseSha,
    headSha,
    "--",
  ]);
  if (run.kind === "error") return run;
  if (run.value.exitCode !== 0) {
    return {
      kind: "error",
      message: `git diff --find-renames failed: ${run.value.stderr.trim() || `exit ${run.value.exitCode}`}. Repair: fetch ${baseSha} and ${headSha} with full history, then run this check again.`,
    };
  }
  const decoded = decodeUtf8(
    run.value.stdout,
    `git diff --find-renames between ${baseSha} and ${headSha}`,
    "use UTF-8 file paths in git",
  );
  if (decoded.kind === "error") return decoded;
  const fields = decoded.value.split("\0");
  const renames = new Map<string, string>();
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [status, oldPath, newPath] = fields.slice(index, index + 3);
    if (status?.startsWith("R") && oldPath && newPath) {
      renames.set(oldPath, newPath);
    }
  }
  return { kind: "ok", value: renames };
}
