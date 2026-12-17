import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  readRepositoryGlossary,
  readStagedGlossary,
} from "./repository-glossary.ts";
import {
  type ContentPath,
  contentPathsOf,
  matchesSurface,
  type PublicSurface,
  publicSurfaceFile,
} from "./surface-match.ts";
import {
  judgedNames,
  keptByRenames,
  type PathItem,
  type RenamePair,
} from "./name-moves.ts";
import { segmentWords } from "./plain-words.ts";
import { stagedTexts } from "./staged-texts.ts";
import {
  isWorkspaceRepository,
  listWorkspacePackages,
} from "./package-lister.ts";
import {
  gitInNamesCheck,
  namesOnPaths,
  readRecordedHits,
  recordedHitsFile,
  stagedText,
  trackedFiles,
} from "./glossary.ts";

export { publicSurfaceFile };

export function recordedListSelection(
  selected: readonly string[] | undefined,
  known: readonly { readonly file: string; readonly movedFrom?: string }[],
): readonly string[] | undefined {
  if (selected === undefined) return undefined;
  const knownIds = new Set(
    known.flatMap(({ file, movedFrom }) =>
      movedFrom === undefined ? [file] : [file, movedFrom],
    ),
  );
  const unknown = selected.filter((id) => !knownIds.has(id));
  if (unknown.length > 0) {
    const listed = unknown.map((id) => `"${id}"`).join(", ");
    const valid = known.map(({ file }) => file).join(", ");
    throw new Error(
      `${publicSurfaceFile}: recordedLists names unknown list ${listed}. Repair: remove it or use a known recorded list (${valid}), then run bun run check:names --against <base> again.`,
    );
  }
  return selected;
}

function ownedPathKeys(rawOwned: unknown): readonly string[] {
  return typeof rawOwned === "object" &&
    rawOwned !== null &&
    !Array.isArray(rawOwned)
    ? Object.keys(rawOwned)
    : [];
}

const approvalsShape = `{ "contentPaths": { "<content path>": "<ticket or pull request>" } }`;

function plainObject(value: unknown): ReadonlyMap<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? new Map(Object.entries(value))
    : undefined;
}

function approvalTexts(value: unknown): ReadonlyMap<string, unknown> {
  const fields = plainObject(value);
  const approved = fields?.has("approved")
    ? plainObject(fields.get("approved"))
    : new Map<string, unknown>();
  const byPattern = approved?.has("contentPaths")
    ? plainObject(approved.get("contentPaths"))
    : new Map<string, unknown>();
  if (
    approved === undefined ||
    byPattern === undefined ||
    [...approved.keys()].some((key) => key !== "contentPaths")
  )
    throw new Error(
      `${publicSurfaceFile}: "approved" is not ${approvalsShape}. Repair: write each approval as a string under approved.contentPaths, keyed by its content path.`,
    );
  return byPattern;
}

function contentPathApprovals(
  value: unknown,
  contentPaths: readonly string[],
): ReadonlyMap<string, string> {
  const approvals = new Map<string, string>();
  for (const [pattern, text] of approvalTexts(value)) {
    if (!contentPaths.includes(pattern))
      throw new Error(
        `${publicSurfaceFile}: approved.contentPaths "${pattern}" approves no entry in contentPaths. Repair: remove the approval, or list its pattern in contentPaths in the same reviewed change.`,
      );
    if (typeof text !== "string")
      throw new Error(
        `${publicSurfaceFile}: approved.contentPaths "${pattern}" is not a string. Repair: write the approval as a string naming the ticket or pull request that agreed it.`,
      );
    if (text.trim() !== "") approvals.set(pattern, text.trim());
  }
  return approvals;
}

export const contentPathList = {
  file: publicSurfaceFile,
  gate: "the names check",
  repair:
    "name the content with glossary or plain words instead; a content path takes its approval in the top-level approved object, under contentPaths and keyed by the pattern",
  entries: (_file: string, text: string) => {
    const contentPaths = readPublicSurface(text).contentPaths ?? [];
    const approvals = contentPathApprovals(JSON.parse(text), contentPaths);
    return contentPaths.map((pattern) => ({
      identity: JSON.stringify(["contentPaths", pattern]),
      label: `a content path "${pattern}"`,
      size: 1,
      approved: approvals.get(pattern),
    }));
  },
};

export function readPublicSurface(text: string): PublicSurface {
  const value: unknown = JSON.parse(text);
  const fields = new Map<string, unknown>(
    typeof value === "object" && value !== null ? Object.entries(value) : [],
  );
  function patterns(key: string): string[] {
    const list: unknown = fields.get(key);
    if (
      !Array.isArray(list) ||
      !list.every(
        (item: unknown) => typeof item === "string" && item.trim() !== "",
      )
    )
      throw new Error(
        `${publicSurfaceFile} needs a "${key}" array of non-empty glob patterns. Repair: list the public surface's files.`,
      );
    return list as string[];
  }
  const ownedPaths = ownedPathKeys(fields.get("templateOwnedPaths"));
  const listedTemplatePaths = fields.has("templatePaths")
    ? patterns("templatePaths")
    : [];
  const combinedTemplatePaths =
    fields.has("templatePaths") || ownedPaths.length > 0
      ? [...new Set([...listedTemplatePaths, ...ownedPaths])].toSorted()
      : undefined;
  const code = {
    exports: patterns("exports"),
    consumedExports: patterns("consumedExports"),
    importers: patterns("importers"),
  };
  return {
    ...code,
    ...(fields.has("templateDeclarations")
      ? { templateDeclarations: patterns("templateDeclarations") }
      : {}),
    ...(fields.has("recordedLists")
      ? { recordedLists: patterns("recordedLists") }
      : {}),
    ...(combinedTemplatePaths !== undefined
      ? { templatePaths: combinedTemplatePaths }
      : {}),
    ...(fields.has("contentPaths")
      ? { contentPaths: contentPathsOf(fields.get("contentPaths"), code) }
      : {}),
  };
}

function readOptionalFile(
  root: string,
  path: string,
  staged: boolean,
): string | undefined {
  const present = staged
    ? gitInNamesCheck(root, ["cat-file", "-e", `:${path}`]).exitCode === 0
    : existsSync(join(root, path));
  if (!present) return undefined;
  return staged
    ? stagedText(root, path)
    : readFileSync(join(root, path), "utf8");
}

const templateNamedFiles = ["AGENTS.md"];

function surfaceAt(root: string, staged: boolean): PublicSurface | undefined {
  const text = readOptionalFile(root, publicSurfaceFile, staged);
  return text === undefined ? undefined : readPublicSurface(text);
}

export function repositoryNamePaths(
  root: string,
  staged: boolean,
  paths: readonly string[],
  renames: readonly RenamePair[] = [],
): string[] {
  const surface = surfaceAt(root, staged);
  const contentPaths = surface?.contentPaths ?? [];
  const renamed = keptByRenames(
    renames.filter(({ from }) => !matchesSurface(from, contentPaths)),
  );
  if (surface === undefined) return paths.filter((path) => !renamed.has(path));
  const copies = new Set(
    namesOnPaths([...templateNamedFiles, ...(surface.templatePaths ?? [])]),
  );
  return judgedNames(paths, contentPaths, renamed).filter(
    (path) => !copies.has(path),
  );
}

export function repositoryPathItems(
  root: string,
  staged: boolean,
  items: readonly PathItem[],
  renames: readonly RenamePair[],
): PathItem[] {
  const judged = repositoryNamePaths(
    root,
    staged,
    items.map(({ path }) => path),
    renames,
  );
  const given = new Set(items.map(({ path }) => path));
  return [
    ...items.filter(({ path }) => judged.includes(path)),
    ...judged
      .filter((path) => !given.has(path))
      .map((path) => ({ path, isFile: false })),
  ];
}

const contentPathsByCommit = new Map<string, readonly ContentPath[]>();

function contentPathsAt(
  root: string,
  revision: string,
): readonly ContentPath[] {
  const key = /^[0-9a-f]{40,64}$/.test(revision) ? `${root}\0${revision}` : "";
  const known = contentPathsByCommit.get(key);
  if (known !== undefined) return known;
  const shown = gitInNamesCheck(root, [
    "show",
    `${revision}:${publicSurfaceFile}`,
  ]);
  const found =
    shown.exitCode === 0
      ? (readPublicSurface(shown.stdout.toString()).contentPaths ?? [])
      : [];
  if (key !== "") contentPathsByCommit.set(key, found);
  return found;
}

function baseContentPaths(
  root: string,
  base: string | readonly string[],
): ContentPath[] {
  return [base].flat().flatMap((revision) => contentPathsAt(root, revision));
}

export function droppedContentFiles(
  root: string,
  staged: boolean,
  base: string | readonly string[],
): string[] {
  const current = surfaceAt(root, staged)?.contentPaths ?? [];
  const lost = baseContentPaths(root, base).filter(
    (pattern) => !current.includes(pattern),
  );
  if (lost.length === 0) return [];
  return trackedFiles(root, staged).filter(
    (file) => matchesSurface(file, lost) && !matchesSurface(file, current),
  );
}

export function basePathWords(
  root: string,
  staged: boolean,
  base: string | readonly string[],
  files: readonly string[],
): string[] {
  const contentPaths = [
    ...(surfaceAt(root, staged)?.contentPaths ?? []),
    ...baseContentPaths(root, base),
  ];
  const judged = files.filter((file) => !matchesSurface(file, contentPaths));
  const dirs = new Set<string>();
  const words: string[] = [];
  for (const file of judged) {
    const parts = file.split("/");
    for (let end = 1; end < parts.length; end += 1) {
      const dir = parts.slice(0, end).join("/");
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      words.push(...segmentWords(dir, false));
    }
    words.push(...segmentWords(file, true));
  }
  return words;
}

function readJsonManifest(
  root: string,
  path: string,
  staged: boolean,
): unknown {
  const text = readOptionalFile(root, path, staged);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${path} is not valid JSON (${detail}). Repair: fix the JSON syntax in ${path} and run the check again.`,
      { cause: error },
    );
  }
}

export function repositoryWorkspacePackages(
  root: string,
  staged: boolean,
  tracked?: readonly string[],
): string[] {
  const files =
    tracked ??
    (existsSync(join(root, ".git")) ? trackedFiles(root, staged) : []);
  return listWorkspacePackages(
    readJsonManifest(root, "package.json", staged),
    files,
    (manifestPath) => readJsonManifest(root, manifestPath, staged),
  );
}

const sourceExtension = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const testSourceExtension = /\.test\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

function isPackageRootSource(pkg: string, path: string): boolean {
  const prefix = `${pkg}/`;
  if (!path.startsWith(prefix)) return false;
  const entry = path.slice(prefix.length);
  return (
    !entry.includes("/") &&
    sourceExtension.test(entry) &&
    !testSourceExtension.test(entry)
  );
}

function uncoveredSourceProblem(
  location: string,
  example: string,
  files?: readonly string[],
): string {
  const detail = files === undefined ? "" : ` (${files.join(", ")})`;
  return `${location} is a Workspace package's source that the public surface does not cover${detail}, so the symbol gate judges none of its names. Repair: add it to the public surface, for example "${example}" under "exports" in ${publicSurfaceFile}.`;
}

function packageSurfaceProblems(
  pkg: string,
  tracked: readonly string[],
  covered: readonly string[],
): string[] {
  const problems: string[] = [];
  const srcPaths = tracked.filter((path) => path.startsWith(`${pkg}/src/`));
  if (
    srcPaths.length > 0 &&
    !srcPaths.some((path) => matchesSurface(path, covered))
  ) {
    problems.push(uncoveredSourceProblem(`${pkg}/src`, `${pkg}/src/**/*.ts`));
  }
  const uncoveredRootPaths = tracked.filter(
    (path) => isPackageRootSource(pkg, path) && !matchesSurface(path, covered),
  );
  if (uncoveredRootPaths.length > 0) {
    problems.push(
      uncoveredSourceProblem(pkg, `${pkg}/*.ts`, uncoveredRootPaths),
    );
  }
  return problems;
}

export function workspacePackageProblems(
  root: string,
  staged: boolean,
): string[] {
  if (!existsSync(join(root, ".git"))) return [];
  const surfaceText = readOptionalFile(root, publicSurfaceFile, staged);
  if (surfaceText === undefined) return [];
  const { exports, consumedExports } = readPublicSurface(surfaceText);
  const covered = [...exports, ...consumedExports];
  const tracked = trackedFiles(root, staged);
  const packages = repositoryWorkspacePackages(root, staged, tracked);
  if (!isWorkspaceRepository(packages)) return [];
  return packages.flatMap((pkg) =>
    packageSurfaceProblems(pkg, tracked, covered),
  );
}

export function surfaceTexts(root: string, staged: boolean) {
  const textOf = (path: string) =>
    staged ? stagedText(root, path) : readFileSync(join(root, path), "utf8");
  const surface = readPublicSurface(textOf(publicSurfaceFile));
  const patterns = [
    ...surface.exports,
    ...surface.consumedExports,
    ...surface.importers,
  ];
  const indexed = new Set<string>();
  const texts = staged
    ? stagedTexts(root, (path) => {
        indexed.add(path);
        return matchesSurface(path, patterns);
      })
    : new Map<string, string>();
  if (!staged) {
    for (const pattern of patterns) {
      const paths = [
        ...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true }),
      ];
      for (const path of paths) texts.set(path, textOf(path));
    }
  }
  for (const pattern of patterns)
    if (![...texts.keys()].some((path) => matchesSurface(path, [pattern])))
      throw new Error(
        `${publicSurfaceFile}: "${pattern}" matches no file. Repair: restore its source files or update the public surface.`,
      );
  const exists = staged
    ? (path: string) => indexed.has(path)
    : (path: string) =>
        existsSync(join(root, path)) && statSync(join(root, path)).isFile();
  return { surface, texts, exists, textOf };
}

export async function publicNameProblems(
  root: string,
  staged: boolean,
  paths?: readonly string[],
  stale: boolean = false,
): Promise<string[]> {
  if (
    paths !== undefined &&
    !paths.some((path) => /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/.test(path))
  )
    return [];
  const {
    surface,
    texts,
    exists,
    textOf: surfaceText,
  } = surfaceTexts(root, staged);
  if (texts.size === 0 && !stale) return [];
  const { publicDeclarations, declarationProblems, followReexports } =
    await import("./public-declarations.ts");
  followReexports(root, texts, surface, exists, surfaceText);
  const declarations = publicDeclarations(root, texts, surface).filter(
    (declaration) => paths === undefined || paths.includes(declaration.path),
  );
  const textOf = (path: string) =>
    staged ? stagedText(root, path) : readFileSync(join(root, path), "utf8");
  return declarationProblems(
    declarations,
    staged ? readStagedGlossary(root) : readRepositoryGlossary(root),
    readRecordedHits(textOf(recordedHitsFile)),
    stale,
  );
}
