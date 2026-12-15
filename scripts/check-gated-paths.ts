import { readChangesets } from "@changesets/read";
import { changedPathsIn, branchGit, zeroSeparated } from "./branch-changes.ts";
import { isGatedPath, listWorkspacePackages } from "./package-lister.ts";

const baseRef = process.env.BASE ?? "origin/main";
const root = process.cwd();
const git = branchGit({
  root,
  base: baseRef,
  rerun: "bun run check:changesets",
});
const changedPaths = changedPathsIn(git);

function readManifest(tree: string, path: string): unknown {
  const text = git("show", `${tree}:${path}`);
  try {
    return JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const where = tree === "" ? "the index" : tree;
    throw new Error(
      `${path} at ${where} is not valid JSON (${detail}). Repair: fix the JSON syntax in ${path}, then run bun run check:changesets again.`,
      { cause: error },
    );
  }
}

function packagesAt(tree: string, paths: readonly string[]): string[] {
  return paths.includes("package.json")
    ? listWorkspacePackages(readManifest(tree, "package.json"), paths, (path) =>
        readManifest(tree, path),
      )
    : ["."];
}

type RepositoryGatedPaths =
  | { readonly kind: "listed"; readonly globs: readonly Bun.Glob[] }
  | { readonly kind: "refused"; readonly refusal: string };

function repositoryGatedPaths(
  tree: string,
  paths: readonly string[],
): RepositoryGatedPaths {
  const none = { kind: "listed", globs: [] } as const;
  if (!paths.includes("package.json")) return none;
  const changesets: unknown = Reflect.get(
    Object(readManifest(tree, "package.json")),
    "changesets",
  );
  if (changesets === undefined) return none;
  const patterns: unknown =
    typeof changesets === "object" && changesets !== null
      ? Reflect.get(changesets, "gatedPaths")
      : null;
  if (patterns === undefined) return none;
  if (
    Array.isArray(patterns) &&
    patterns.every(
      (pattern: unknown): pattern is string =>
        typeof pattern === "string" && pattern !== "",
    )
  )
    return {
      kind: "listed",
      globs: patterns.map((pattern) => new Bun.Glob(pattern)),
    };
  return {
    kind: "refused",
    refusal: `package.json changesets is ${JSON.stringify(changesets)}, which gives no gatedPaths list of path patterns, so the changeset check cannot tell which of this repository's own paths need a changeset. Repair: write "changesets": { "gatedPaths": ["skills/**"] } with one non-empty glob pattern per path, or remove it, then run bun run check:changesets again.\n`,
  };
}

if (import.meta.main) {
  git("cat-file", "-e", `${baseRef}^{commit}`);
  const mergeBase = git("merge-base", baseRef, "HEAD").trim();
  const trees = [
    [
      mergeBase,
      zeroSeparated(git("ls-tree", "-r", "-z", "--name-only", mergeBase)),
    ],
    ["", zeroSeparated(git("ls-files", "-z"))],
  ] as const;
  const packages = [
    ...new Set(trees.flatMap(([tree, paths]) => packagesAt(tree, paths))),
  ];
  const [atBase, inIndex] = trees.map(([tree, paths]) =>
    repositoryGatedPaths(tree, paths),
  );
  const listed = [atBase, inIndex].flatMap((read) =>
    read?.kind === "listed" ? read.globs : [],
  );
  const refusal = inIndex?.kind === "refused" ? inIndex.refusal : undefined;
  const gatedPaths = [
    ...new Set([
      ...changedPaths(mergeBase, "HEAD"),
      ...changedPaths("--cached", mergeBase),
      ...changedPaths(mergeBase),
    ]),
  ].filter(
    (path) =>
      isGatedPath(path, packages) || listed.some((glob) => glob.match(path)),
  );
  const [firstGatedPath] = gatedPaths;

  if (refusal !== undefined) {
    process.stderr.write(refusal);
    process.exitCode = 1;
  } else if (
    firstGatedPath !== undefined &&
    (await readChangesets(root, baseRef)).length === 0
  ) {
    const untracked = zeroSeparated(
      git(
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ".changeset",
      ),
    ).filter((path) => path.endsWith(".md") && !path.endsWith("/README.md"));
    const named = untracked.join(" ");
    process.stderr.write(
      untracked.length > 0
        ? `This branch changes ${gatedPaths.length} gated path(s) (first: ${JSON.stringify(firstGatedPath)}) and its changeset ${named} is untracked, so git does not count it. Repair: run git add ${named}, then bun run check:changesets again.\n`
        : `This branch changes ${gatedPaths.length} gated path(s) (first: ${JSON.stringify(firstGatedPath)}) and adds no changeset. Repair: run bun run --bun changeset add, then git add .changeset. For a change with no consumer effect, run bun run --bun changeset add --empty instead.\n`,
    );
    process.exitCode = 1;
  }
}
