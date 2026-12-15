import { gitEnvironment } from "./git-environment.ts";

type BranchChanges = {
  readonly mergeBase: string;
  readonly changedPaths: readonly string[];
  readonly git: (...args: readonly string[]) => string;
};

type BranchRequest = {
  readonly root: string;
  readonly base: string;
  readonly rerun: string;
};

const gitMilliseconds = 4_000;

export function zeroSeparated(text: string): string[] {
  return text.split("\0").filter((path) => path !== "");
}

export function branchGit({ root, base, rerun }: BranchRequest) {
  const env = gitEnvironment(process.env);
  return (...args: readonly string[]): string => {
    const run = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: gitMilliseconds,
      killSignal: "SIGKILL",
    });
    if (run.exitCode === 0) return run.stdout.toString();
    if (args[0] === "cat-file")
      throw new Error(
        `Base ${JSON.stringify(base)} is missing. Repair: Push main first: run bun run check, then git push -u origin main; rerun bun run check:pr after the push. Or pass a base with BASE=<commit> ${rerun} (or bun run check:pr).`,
      );
    throw new Error(
      `git ${args.join(" ")} exited ${run.exitCode}: ${run.stderr.toString().trim()}. Repair: fetch ${base} with full history, then run ${rerun} again.`,
    );
  };
}

export function changedPathsIn(git: (...args: readonly string[]) => string) {
  return (...range: readonly string[]): string[] =>
    zeroSeparated(
      git(
        "diff",
        "--ignore-submodules=none",
        "--no-renames",
        "-z",
        "--name-only",
        "--no-relative",
        ...range,
      ),
    );
}

export function branchChanges(request: BranchRequest): BranchChanges {
  const git = branchGit(request);
  git("cat-file", "-e", `${request.base}^{commit}`);
  const mergeBase = git("merge-base", request.base, "HEAD").trim();
  const changed = changedPathsIn(git);
  return {
    mergeBase,
    changedPaths: [
      ...new Set([
        ...changed(mergeBase, "HEAD"),
        ...changed("--cached", mergeBase),
        ...changed(mergeBase),
      ]),
    ],
    git,
  };
}
