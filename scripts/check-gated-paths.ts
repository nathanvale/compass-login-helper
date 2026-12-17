import { readChangesets } from "@changesets/read";
import { changedPathsIn, branchGit, zeroSeparated } from "./branch-changes.ts";
import { isGatedPath, listWorkspacePackages } from "./package-lister.ts";
import { entryRefusalOf, runEntry } from "./refusal-entry.ts";

type Git = ReturnType<typeof branchGit>;

function readManifest(git: Git, tree: string, path: string): unknown {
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

function packagesAt(
  git: Git,
  tree: string,
  paths: readonly string[],
): string[] {
  return paths.includes("package.json")
    ? listWorkspacePackages(
        readManifest(git, tree, "package.json"),
        paths,
        (path) => readManifest(git, tree, path),
      )
    : ["."];
}

type RepositoryGatedPaths =
  | { readonly kind: "listed"; readonly globs: readonly Bun.Glob[] }
  | { readonly kind: "refused"; readonly refusal: string };

function repositoryGatedPaths(
  git: Git,
  tree: string,
  paths: readonly string[],
): RepositoryGatedPaths {
  const none = { kind: "listed", globs: [] } as const;
  if (!paths.includes("package.json")) return none;
  const changesets: unknown = Reflect.get(
    Object(readManifest(git, tree, "package.json")),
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

const ACTION_LINE = /^Action: \S/;

function isMajorWithoutAction(changeset: {
  readonly releases: readonly { readonly type: string }[];
  readonly summary: string;
}): boolean {
  return (
    changeset.releases.some((release) => release.type === "major") &&
    !changeset.summary
      .split("\n")
      .slice(1)
      .some((line) => ACTION_LINE.test(line))
  );
}

type AddedChangeset = Awaited<ReturnType<typeof readChangesets>>[number];

const changesetFile = (changeset: AddedChangeset) =>
  `.changeset/${changeset.id}.md`;

function isPackageManifestPath(path: string): boolean {
  return path === "package.json" || path.endsWith("/package.json");
}

function versionLevelRefusal(
  changesets: readonly AddedChangeset[],
  gatedPaths: readonly string[],
): string | undefined {
  const lacking = changesets.find(isMajorWithoutAction);
  if (lacking !== undefined)
    return `The major changeset ${changesetFile(lacking)} has no line after its first that starts with "Action: ". Repair: under the front matter of ${changesetFile(lacking)}, write a one-line summary of the change first and then, on a line of its own after it, Action: and what the reader of the major change must do; then run bun run check:changesets again.\n`;
  const firstSourcePath = gatedPaths.find(
    (path) => !isPackageManifestPath(path),
  );
  if (
    firstSourcePath === undefined ||
    changesets.length === 0 ||
    changesets.some((changeset) => changeset.releases.length > 0)
  )
    return undefined;
  const files = changesets.map(changesetFile).join(", ");
  return `This branch changes ${gatedPaths.length} gated path(s) (first: ${JSON.stringify(firstSourcePath)}) and every changeset it adds is empty (${files}), so none names a package and its version level. Repair: write the package and its version level in the front matter of ${files}, as "<package name>": patch, or run bun run --bun changeset add and git add .changeset; then run bun run check:changesets again.\n`;
}

async function checkGatedPaths(): Promise<number> {
  const baseRef = process.env.BASE ?? "origin/main";
  const root = process.cwd();
  const git = branchGit({
    root,
    base: baseRef,
    rerun: "bun run check:changesets",
  });
  const changedPaths = changedPathsIn(git);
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
    ...new Set(trees.flatMap(([tree, paths]) => packagesAt(git, tree, paths))),
  ];
  const [atBase, inIndex] = trees.map(([tree, paths]) =>
    repositoryGatedPaths(git, tree, paths),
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
  const changesets =
    refusal === undefined && firstGatedPath !== undefined
      ? await readChangesets(root, baseRef)
      : [];
  const levelRefusal = versionLevelRefusal(changesets, gatedPaths);

  if (refusal !== undefined) {
    process.stderr.write(refusal);
    return 1;
  }
  if (levelRefusal !== undefined) {
    process.stderr.write(levelRefusal);
    return 1;
  }
  if (firstGatedPath !== undefined && changesets.length === 0) {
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
        : `This branch changes ${gatedPaths.length} gated path(s) (first: ${JSON.stringify(firstGatedPath)}) and adds no changeset. Repair: run bun run --bun changeset add and choose patch, minor or major for each package the change reaches, then git add .changeset and run bun run check:changesets again.\n`,
    );
    return 1;
  }
  return 0;
}

if (import.meta.main)
  await runEntry(entryRefusalOf("check:changesets"), checkGatedPaths);
