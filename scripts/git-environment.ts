import { existsSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, resolve, sep } from "node:path";

export const repositoryLocation: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
  "GIT_QUARANTINE_PATH",
];

export function withoutRepositoryLocation(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !repositoryLocation.includes(name)),
  );
}

// Platform: a git call that must fail the same way everywhere: no lock
// contention, no lazy fetch, no credential prompt, no replaced objects.
export const gitHardening: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

export function gitEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return { ...withoutRepositoryLocation(env), ...gitHardening };
}

const indexCheckMilliseconds = 10_000;

export type StagedEnvironment =
  | {
      readonly kind: "environment";
      readonly env: Record<string, string | undefined>;
    }
  | { readonly kind: "refused"; readonly refusal: string };

const unsetRepair = "or unset GIT_INDEX_FILE to check the default index";

export function gitStagedEnvironment(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  limitMilliseconds: number = indexCheckMilliseconds,
): StagedEnvironment {
  const clean = gitEnvironment(env);
  const indexFile = env.GIT_INDEX_FILE;
  if (indexFile === undefined || indexFile === "")
    return { kind: "environment", env: clean };
  const named = `GIT_INDEX_FILE ${JSON.stringify(indexFile)}`;
  const gitDir = Bun.spawnSync(["git", "rev-parse", "--absolute-git-dir"], {
    cwd: root,
    env: clean,
    stdout: "pipe",
    stderr: "pipe",
    timeout: limitMilliseconds,
    killSignal: "SIGKILL",
  });
  if (gitDir.exitedDueToTimeout)
    return {
      kind: "refused",
      refusal: `${named} cannot be checked: git rev-parse --absolute-git-dir did not exit within ${String(limitMilliseconds)} ms in ${root}. Repair: find what holds git there (a stale index.lock, a hung hook or a stalled disk), then run the check again.`,
    };
  const gitDirPath = gitDir.stdout.toString().trim();
  if (gitDir.exitCode !== 0 || gitDirPath === "")
    return {
      kind: "refused",
      refusal: `${named} cannot be checked: git rev-parse --absolute-git-dir exited ${String(gitDir.exitCode)} in ${root} and named no git folder (${gitDir.stderr.toString().trim().split("\n")[0] ?? ""}). Repair: run the check inside the repository whose index GIT_INDEX_FILE names, ${unsetRepair}.`,
    };
  const resolvedIndex = resolve(root, indexFile);
  const realDir = realpathSync(gitDirPath);
  if (!existsSync(resolvedIndex))
    return {
      kind: "refused",
      refusal: `${named} names ${resolvedIndex}, which does not exist. Repair: point GIT_INDEX_FILE at an index file inside ${realDir}, ${unsetRepair}.`,
    };
  const realIndex = realpathSync(resolvedIndex);
  return realIndex.startsWith(`${realDir}${sep}`)
    ? { kind: "environment", env: { ...clean, GIT_INDEX_FILE: realIndex } }
    : {
        kind: "refused",
        refusal: `${named} resolves to ${realIndex}, outside the git folder ${realDir}. Repair: point GIT_INDEX_FILE at an index file inside ${realDir}, ${unsetRepair}.`,
      };
}

export function stagedEnvironment(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const staged = gitStagedEnvironment(root, env);
  if (staged.kind === "refused") throw new Error(staged.refusal);
  return staged.env;
}

// Platform: `bun run` prepends the caller's node_modules/.bin folders to PATH,
// and a git hook exports the caller's repository location.
export function ownTools(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return {
    ...withoutRepositoryLocation(env),
    PATH: (env.PATH ?? "")
      .split(delimiter)
      .filter(
        (entry) =>
          basename(entry) !== ".bin" ||
          basename(dirname(entry)) !== "node_modules",
      )
      .join(delimiter),
  };
}
