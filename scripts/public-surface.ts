import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  readRepositoryGlossary,
  readStagedGlossary,
} from "./repository-glossary.ts";
import {
  matchesSurface,
  type PublicSurface,
  publicSurfaceFile,
} from "./surface-match.ts";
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
  return {
    exports: patterns("exports"),
    consumedExports: patterns("consumedExports"),
    importers: patterns("importers"),
    ...(fields.has("templateDeclarations")
      ? { templateDeclarations: patterns("templateDeclarations") }
      : {}),
    ...(fields.has("recordedLists")
      ? { recordedLists: patterns("recordedLists") }
      : {}),
    ...(combinedTemplatePaths !== undefined
      ? { templatePaths: combinedTemplatePaths }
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

export function repositoryNamePaths(
  root: string,
  staged: boolean,
  paths: readonly string[],
): string[] {
  const text = readOptionalFile(root, publicSurfaceFile, staged);
  if (text === undefined) return [...paths];
  const copies = new Set(
    namesOnPaths([
      ...templateNamedFiles,
      ...(readPublicSurface(text).templatePaths ?? []),
    ]),
  );
  return paths.filter((path) => !copies.has(path));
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
