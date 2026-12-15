import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  asRecord,
  findAuditReport,
  hasZeroOtherIssues,
} from "./fallow-audit-report.ts";
import { type MovedEntries, readMovedEntries } from "./fallow-entry-moves.ts";
import { runFallowProcess } from "./fallow-process.ts";

const repositoryLocation = new Set(
  "GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX GIT_SUPER_PREFIX GIT_QUARANTINE_PATH".split(
    " ",
  ),
);
type Env = Readonly<Record<string, string | undefined>>;

function withoutRepositoryLocation(
  env: Env,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !repositoryLocation.has(name)),
  );
}

const check = "quality:fallow:gate";
const remoteMain = "origin/main";
const common = ["--baseline-mode", "identity", "--quiet"];
const usage = `Usage: bun run ${check} [--staged]\n`;
const noCommitNotice = `${check}: no commit exists yet, so the Fallow diff gate has nothing to compare; commit once to enable diff checks.`;
const upgradeIgnoreEnv = "TEMPLATE_UPGRADE_FALLOW_IGNORE_PATTERNS";
const ruleSeverityPrefix = "rule-severity: ";
const protectedRules = new Set(["weakened-tests", "added-suppression"]);
const templateRecordFiles = [".template.json", ".cli-design-template.json"];
const ignorePatternEvidence =
  /^(ignorePatterns|entry|boundaries\.coverage\.allowUnmatched):\s*\+\s*(.+)$/u;
const upgradeSkipListLine = /^\s*-\s+adds `([^`]+)` to Fallow's skip list\s*$/u;
const upgradeRuleLine = /^\s*-\s+relaxes `([^`]+)` in Fallow's rules\s*$/u;

export type Finished = {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
};
export type Written = (text: string) => void;
export type GatePlan = {
  readonly base: string;
  readonly notice: string | null;
};

const gitTimeoutMilliseconds = 15_000;
const gitHardening: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

function git(
  root: string,
  args: readonly string[],
  env: Env = process.env,
  extra: Readonly<Record<string, string>> = {},
): Finished {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: { ...withoutRepositoryLocation(env), ...gitHardening, ...extra },
    stdout: "pipe",
    stderr: "pipe",
    timeout: gitTimeoutMilliseconds,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout)
    throw failure(
      `git ${args[0] ?? ""} did not finish within ${gitTimeoutMilliseconds} ms.`,
      "resolve the Git lock or slow disk, then run the check again.",
    );
  return {
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
    code: result.exitCode,
  };
}

function hasRemoteMain(root: string, env: Env = process.env): boolean {
  const ref = `refs/remotes/${remoteMain}^{commit}`;
  return git(root, ["rev-parse", "--verify", "--quiet", ref], env).code === 0;
}

function hasHeadCommit(root: string, env: Env = process.env): boolean {
  return (
    git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], env)
      .code === 0
  );
}

function failure(reason: string, repair: string): Error {
  return new Error(`${check}: ${reason} Repair: ${repair}`);
}

export function planGate(
  root: string,
  head: string,
  env: Env = process.env,
): GatePlan {
  if (!hasRemoteMain(root, env))
    return {
      base: "HEAD",
      notice: `${check}: ${remoteMain} is missing, so the Fallow gate compares with HEAD only (this repository has no remote main to compare with). Repair: run git fetch origin main to compare with the merge base.`,
    };
  const mergeBase = git(root, ["merge-base", remoteMain, head], env);
  if (mergeBase.code !== 0 || mergeBase.stdout === "")
    throw failure(
      `${remoteMain} shares no history with ${head}.`,
      "fetch full history with git fetch --unshallow origin main, then run the check again.",
    );
  return { base: mergeBase.stdout, notice: null };
}

async function runFallow(
  root: string,
  tree: string,
  args: readonly string[],
  env: Env = withoutRepositoryLocation(process.env),
): Promise<Finished> {
  const fallow = join(root, "node_modules/.bin/fallow");
  if (!existsSync(fallow))
    throw failure(
      `${fallow} is missing.`,
      "run bun install --frozen-lockfile, then run the check again.",
    );
  return await runFallowProcess(fallow, tree, args, env, failure);
}

function mergeParents(root: string): string[] {
  const path = git(root, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout;
  const file = path.startsWith("/") ? path : join(root, path);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

// Platform: Bun and TypeScript resolve static relative imports from the file's folder, so this
// script mirrors scripts/git-environment.ts while running at generated-repository/scripts/ and scripts/.
const unsetIndexRepair = "or unset GIT_INDEX_FILE to check the default index.";

function stagedIndexOverride(
  root: string,
  env: Env,
): Readonly<Record<string, string>> {
  const indexFile = env.GIT_INDEX_FILE;
  if (!indexFile) return {};
  const named = `GIT_INDEX_FILE ${JSON.stringify(indexFile)}`;
  const gitDir = git(root, ["rev-parse", "--absolute-git-dir"], env);
  if (gitDir.code !== 0 || !gitDir.stdout)
    throw failure(
      `${named} cannot be checked: git rev-parse --absolute-git-dir exited ${String(gitDir.code)} in ${root}.`,
      `run the check inside the repository whose index GIT_INDEX_FILE names, ${unsetIndexRepair}`,
    );
  const resolved = resolve(root, indexFile);
  const realDir = realpathSync(gitDir.stdout);
  const repair = `point GIT_INDEX_FILE at an index file inside ${realDir}, ${unsetIndexRepair}`;
  if (!existsSync(resolved))
    throw failure(`${named} names ${resolved}, which does not exist.`, repair);
  const realIndex = realpathSync(resolved);
  if (!realIndex.startsWith(`${realDir}${sep}`))
    throw failure(
      `${named} resolves to ${realIndex}, outside the git folder ${realDir}.`,
      repair,
    );
  return { GIT_INDEX_FILE: realIndex };
}

function stagedTree(
  root: string,
  env: Env,
  override: Readonly<Record<string, string>>,
): string {
  const tree = git(root, ["write-tree"], env, override);
  if (tree.code !== 0)
    throw failure(
      `git could not write the staged tree: ${tree.stderr}.`,
      "resolve the unmerged paths, stage the result, then run the check again.",
    );
  return tree.stdout;
}

function stagedCommit(root: string, tree: string): string {
  const parents = ["HEAD", ...mergeParents(root)].flatMap((parent) => [
    "-p",
    parent,
  ]);
  const commit = git(root, [
    "-c",
    "user.name=fallow-gate",
    "-c",
    "user.email=fallow-gate@local",
    "commit-tree",
    ...parents,
    "-m",
    "pre-commit fallow audit",
    tree,
  ]);
  if (commit.code !== 0)
    throw failure(
      `git could not commit the staged tree: ${commit.stderr}.`,
      "fix the Git error above, then run the check again.",
    );
  return commit.stdout;
}

function removeScratch(root: string, scratch: string, tree: string): void {
  const link = join(tree, "node_modules");
  if (existsSync(link) && lstatSync(link).isSymbolicLink()) rmSync(link);
  const removed = git(
    root,
    ["worktree", "remove", "--force", tree],
    withoutRepositoryLocation(process.env),
  );
  if (removed.code !== 0)
    process.stderr.write(
      `${check}: could not remove the temporary worktree ${tree}. Repair: run git worktree prune.\n`,
    );
  rmSync(scratch, { force: true, recursive: true });
}

function auditArgs(mode: readonly string[], allowed: Allowance): string[] {
  return [...mode, ...common, ...(allows(allowed) ? ["--format", "json"] : [])];
}

async function gateStagedTree(
  root: string,
  say: Written,
  env: Env,
): Promise<Finished> {
  const override = stagedIndexOverride(root, env);
  if (!hasRemoteMain(root, env) && !hasHeadCommit(root, env)) {
    say(noCommitNotice);
    return { stdout: "", stderr: "", code: 0 };
  }
  const staged = stagedTree(root, env, override);
  if (!hasRemoteMain(root, env)) {
    const audit = planGate(root, "HEAD", env);
    say(audit.notice ?? "");
    const allowed = allowedPatterns(
      root,
      audit.base,
      "HEAD",
      env,
      false,
      staged,
    );
    const stagedEnv = { ...withoutRepositoryLocation(env), ...override };
    return acceptAllowedFindings(
      await runFallow(root, root, auditArgs(["--staged"], allowed), stagedEnv),
      allowed,
    );
  }
  const commit = stagedCommit(root, staged);
  const audit = planGate(root, commit, env);
  const allowed = allowedPatterns(root, audit.base, commit, env, false);
  const scratch = mkdtempSync(join(tmpdir(), "fallow-audit-"));
  const tree = join(scratch, "tree");
  try {
    const added = git(
      root,
      [
        "-c",
        "core.hooksPath=/dev/null",
        "worktree",
        "add",
        "--quiet",
        "--detach",
        tree,
        commit,
      ],
      withoutRepositoryLocation(env),
    );
    if (added.code !== 0)
      throw failure(
        `git could not open the staged tree in a temporary worktree: ${added.stderr}.`,
        "run git worktree prune, then run the check again.",
      );
    symlinkSync(join(root, "node_modules"), join(tree, "node_modules"));
    const args = auditArgs(["--base", audit.base], allowed);
    return acceptAllowedFindings(
      await runFallow(root, tree, args, withoutRepositoryLocation(env)),
      allowed,
    );
  } finally {
    removeScratch(root, scratch, tree);
  }
}

function allowedUpgradeIgnorePatterns(env: Env): ReadonlySet<string> {
  const raw = env[upgradeIgnoreEnv];
  if (raw === undefined || raw === "") return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  return new Set(
    parsed.filter(
      (entry): entry is string => typeof entry === "string" && entry !== "",
    ),
  );
}

function readTemplateRevisionAt(
  root: string,
  rev: string,
  env: Env,
): string | undefined {
  for (const file of templateRecordFiles) {
    const shown = git(root, ["show", `${rev}:${file}`], env);
    if (shown.code !== 0 || shown.stdout === "") continue;
    try {
      const revText = asRecord(JSON.parse(shown.stdout))?.templateRevision;
      if (typeof revText === "string" && revText !== "") return revText;
    } catch {
      continue;
    }
  }
  return undefined;
}

function parseUpgradeCommitPatterns(body: string): string[] {
  const entries: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const skip = upgradeSkipListLine.exec(line)?.[1];
    if (skip !== undefined) entries.push(skip);
    const rule = upgradeRuleLine.exec(line)?.[1];
    if (rule !== undefined) entries.push(`${ruleSeverityPrefix}${rule}`);
  }
  return entries;
}

function allowedUpgradePatterns(
  root: string,
  base: string,
  head: string,
  env: Env,
  checkWorkingTreeClean: boolean,
): ReadonlySet<string> {
  const fromEnv = allowedUpgradeIgnorePatterns(env);
  if (fromEnv.size > 0) return fromEnv;
  if (base === head) return new Set();
  const baseRev = readTemplateRevisionAt(root, base, env);
  const headRev = readTemplateRevisionAt(root, head, env);
  if (!baseRev || !headRev || baseRev === headRev) return new Set();
  if (
    checkWorkingTreeClean &&
    git(root, ["diff", "--quiet", head, "--", ".fallowrc.json"], env).code !== 0
  )
    return new Set();
  const commits = git(
    root,
    ["log", "--format=%H", `${base}..${head}`, "--", ".template.json"],
    env,
  );
  if (commits.code !== 0 || commits.stdout === "") return new Set();
  const allowed = new Set<string>();
  for (const sha of commits.stdout.split(/\r?\n/).filter(Boolean)) {
    const body = git(root, ["log", "-1", "--format=%B", sha], env);
    if (body.code === 0)
      for (const entry of parseUpgradeCommitPatterns(body.stdout))
        allowed.add(entry);
  }
  return allowed;
}

type Allowance = {
  readonly upgrade: ReadonlySet<string>;
  readonly moved: MovedEntries;
};

function allows(allowance: Allowance): boolean {
  return allowance.upgrade.size > 0 || allowance.moved.size > 0;
}

function allowedPatterns(
  root: string,
  base: string,
  head: string,
  env: Env,
  clean: boolean,
  movedTo: string = head,
): Allowance {
  const upgrade = allowedUpgradePatterns(root, base, head, env, clean);
  if (
    clean &&
    git(root, ["diff", "--quiet", head, "--", ".fallowrc.json"], env).code !== 0
  )
    return { upgrade, moved: new Map() };
  const read = (args: readonly string[]) => git(root, args, env);
  return { upgrade, moved: readMovedEntries(read, base, movedTo) };
}

function isAllowedIgnoreFinding(
  entry: unknown,
  allowed: ReadonlySet<string>,
  moved: MovedEntries,
): boolean {
  const f = asRecord(entry);
  if (
    f?.rule !== "weakened-tests" ||
    f.path !== ".fallowrc.json" ||
    typeof f.evidence !== "string"
  )
    return false;
  if (f.kind === "ignore-pattern") {
    const m = ignorePatternEvidence.exec(f.evidence);
    if (!m?.[1] || !m[2]) return false;
    if (moved.get(m[1])?.has(m[2].trim())) return true;
    const key =
      m[1] === "ignorePatterns" ? m[2].trim() : `${m[1]}: ${m[2].trim()}`;
    return allowed.has(key);
  }
  if (f.kind === "rule-severity") {
    const ev = f.evidence.trim();
    const rule = ev.split(":")[0]?.trim() ?? "";
    return (
      !protectedRules.has(rule) && allowed.has(`${ruleSeverityPrefix}${ev}`)
    );
  }
  return false;
}

function onlyAllowedIgnoreFindings(
  stdout: string,
  allowance: Allowance,
): boolean {
  if (!allows(allowance)) return false;
  const parsed = findAuditReport(stdout);
  if (parsed?.verdict !== "fail" || !hasZeroOtherIssues(parsed)) return false;
  const diffRisk = asRecord(parsed.diff_risk);
  const findings = Array.isArray(diffRisk?.findings) ? diffRisk.findings : [];
  return (
    findings.length > 0 &&
    findings.every((entry) =>
      isAllowedIgnoreFinding(entry, allowance.upgrade, allowance.moved),
    )
  );
}

function acceptAllowedFindings(result: Finished, allowed: Allowance): Finished {
  if (result.code !== 0 && onlyAllowedIgnoreFindings(result.stdout, allowed))
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  return result;
}

export async function runFallowGate(
  args: readonly string[],
  root: string,
  say: Written = (text) => process.stderr.write(`${text}\n`),
  env: Env = process.env,
): Promise<Finished> {
  const staged = args[0] === "--staged";
  if (args.length > 1 || (args.length === 1 && !staged))
    return { stdout: "", stderr: usage, code: 2 };
  try {
    const tree = realpathSync(root);
    if (staged) return await gateStagedTree(tree, say, env);
    if (!hasRemoteMain(tree, env) && !hasHeadCommit(tree, env)) {
      say(noCommitNotice);
      return { stdout: "", stderr: "", code: 0 };
    }
    const audit = planGate(tree, "HEAD", env);
    if (audit.notice !== null) say(audit.notice);
    const result = await runFallow(
      tree,
      tree,
      ["--base", audit.base, ...common, "--format", "json"],
      withoutRepositoryLocation(env),
    );
    const allowed = allowedPatterns(tree, audit.base, "HEAD", env, true);
    return acceptAllowedFindings(result, allowed);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { stdout: "", stderr: `${reason}\n`, code: 2 };
  }
}

if (import.meta.main) {
  const result = await runFallowGate(process.argv.slice(2), process.cwd());
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
