const globMeta = /[*?[\]{}]/;

type CompiledGlob = {
  readonly glob: Bun.Glob;
  readonly segments: readonly string[];
  readonly segmentGlobs: readonly (Bun.Glob | undefined)[];
};

type WorkspaceRules = {
  readonly literalIncludes: ReadonlySet<string>;
  readonly globIncludes: readonly CompiledGlob[];
  readonly exclusions: readonly Bun.Glob[];
};

function compileGlob(pattern: string): CompiledGlob {
  const segments = pattern.split("/");
  return {
    glob: new Bun.Glob(pattern),
    segments,
    segmentGlobs: segments.map((segment) =>
      segment !== "**" && globMeta.test(segment)
        ? new Bun.Glob(segment)
        : undefined,
    ),
  };
}

function matchesSegment(
  patternSegment: string,
  segmentGlob: Bun.Glob | undefined,
  folderSegment: string,
): boolean {
  if (folderSegment.startsWith(".") && !patternSegment.startsWith("."))
    return false;
  return segmentGlob === undefined
    ? patternSegment === folderSegment
    : segmentGlob.match(folderSegment);
}

function expandGlobstar(
  positions: ReadonlySet<number>,
  folderParts: readonly string[],
): Set<number> {
  const next = new Set<number>();
  for (const start of positions) {
    next.add(start);
    for (let index = start; index < folderParts.length; index += 1) {
      const part = folderParts[index];
      if (part === undefined || part.startsWith(".")) break;
      next.add(index + 1);
    }
  }
  return next;
}

function advanceSegment(
  positions: ReadonlySet<number>,
  patternSegment: string,
  segmentGlob: Bun.Glob | undefined,
  folderParts: readonly string[],
): Set<number> {
  const next = new Set<number>();
  for (const index of positions) {
    const folderSegment = folderParts[index];
    if (
      folderSegment !== undefined &&
      matchesSegment(patternSegment, segmentGlob, folderSegment)
    )
      next.add(index + 1);
  }
  return next;
}

function alignsWithDotRule(
  compiled: CompiledGlob,
  folderParts: readonly string[],
): boolean {
  let reachable = new Set<number>([0]);
  for (let index = 0; index < compiled.segments.length; index += 1) {
    const patternSegment = compiled.segments[index];
    if (patternSegment === undefined) return false;
    reachable =
      patternSegment === "**"
        ? expandGlobstar(reachable, folderParts)
        : advanceSegment(
            reachable,
            patternSegment,
            compiled.segmentGlobs[index],
            folderParts,
          );
    if (reachable.size === 0) return false;
  }
  return reachable.has(folderParts.length);
}

function matchesGlobInclude(compiled: CompiledGlob, folder: string): boolean {
  if (!compiled.glob.match(folder)) return false;
  const folderParts = folder.split("/");
  if (!folderParts.some((part) => part.startsWith("."))) return true;
  return alignsWithDotRule(compiled, folderParts);
}

function normalizePattern(raw: string): string {
  let result = raw;
  while (result.startsWith("./")) result = result.slice(2);
  while (result.endsWith("/")) result = result.slice(0, -1);
  return result;
}

function readPatternList(value: unknown, where: string): string[] {
  if (!Array.isArray(value))
    throw new Error(
      `package.json: ${where} must be an array of workspace pattern strings. Repair: write ${where} as an array of strings, such as ["packages/*"].`,
    );
  const patterns: string[] = [];
  for (const item of value) {
    if (typeof item !== "string")
      throw new Error(
        `package.json: ${where} must be an array of workspace pattern strings. Repair: write ${where} as an array of strings, such as ["packages/*"].`,
      );
    patterns.push(item);
  }
  return patterns;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readWorkspacesValue(
  workspaces: unknown,
): readonly string[] | undefined {
  if (workspaces === undefined) return undefined;
  if (Array.isArray(workspaces))
    return readPatternList(workspaces, "workspaces");
  if (!isPlainObject(workspaces))
    throw new Error(
      'package.json: workspaces must be an array or an object with a "packages" array. Repair: write workspaces as ["packages/*"] or { "packages": ["packages/*"] }.',
    );
  const packages = new Map<string, unknown>(Object.entries(workspaces)).get(
    "packages",
  );
  return packages === undefined
    ? undefined
    : readPatternList(packages, "workspaces.packages");
}

function workspacePatterns(
  rootManifest: unknown,
): readonly string[] | undefined {
  if (rootManifest === undefined || rootManifest === null) return undefined;
  if (!isPlainObject(rootManifest))
    throw new Error(
      "package.json must be a JSON object. Repair: write the root manifest as a JSON object.",
    );
  const workspaces = new Map<string, unknown>(Object.entries(rootManifest)).get(
    "workspaces",
  );
  return readWorkspacesValue(workspaces);
}

function trackedPackageFolders(trackedPaths: readonly string[]): Set<string> {
  const folders = new Set<string>();
  for (const rawPath of trackedPaths) {
    const path = normalizePattern(rawPath);
    if (!path.endsWith("/package.json")) continue;
    const folder = path.slice(0, -"/package.json".length);
    if (folder !== "" && folder !== ".") folders.add(folder);
  }
  return folders;
}

function compileWorkspaceRules(patterns: readonly string[]): WorkspaceRules {
  const literalIncludes = new Set<string>();
  const globIncludes: CompiledGlob[] = [];
  const exclusions: Bun.Glob[] = [];

  for (const raw of patterns) {
    if (raw.startsWith("!")) {
      const excluded = normalizePattern(raw.slice(1));
      if (excluded !== "") exclusions.push(new Bun.Glob(excluded));
      continue;
    }
    const included = normalizePattern(raw);
    if (included === "" || included === ".") continue;
    if (globMeta.test(included)) globIncludes.push(compileGlob(included));
    else literalIncludes.add(included);
  }
  return { literalIncludes, globIncludes, exclusions };
}

function matchesWorkspaceRules(folder: string, rules: WorkspaceRules): boolean {
  if (rules.literalIncludes.has(folder)) return true;
  const included = rules.globIncludes.some((compiled) =>
    matchesGlobInclude(compiled, folder),
  );
  const excluded = rules.exclusions.some(
    (glob) => glob.match(folder) || glob.match(`${folder}/`),
  );
  return included && !excluded;
}

function hasPackageName(manifest: unknown): boolean {
  if (!isPlainObject(manifest)) return false;
  const name = new Map<string, unknown>(Object.entries(manifest)).get("name");
  return typeof name === "string" && name.length > 0;
}

export function listWorkspacePackages(
  rootManifest: unknown,
  trackedPaths: readonly string[],
  readPackageManifest?: (manifestPath: string) => unknown,
): string[] {
  const patterns = workspacePatterns(rootManifest);
  if (patterns === undefined) return ["."];
  const rules = compileWorkspaceRules(patterns);
  return [...trackedPackageFolders(trackedPaths)]
    .filter(
      (folder) =>
        matchesWorkspaceRules(folder, rules) &&
        (readPackageManifest === undefined ||
          hasPackageName(readPackageManifest(`${folder}/package.json`))),
    )
    .sort();
}

export function isWorkspaceRepository(packages: readonly string[]): boolean {
  return packages.length !== 1 || packages[0] !== ".";
}

const rootManifest = "package.json";

function gatedPackageFile(path: string, folder: string): boolean {
  const prefix = folder === "." ? "" : `${folder}/`;
  if (!path.startsWith(prefix)) return false;
  const inside = path.slice(prefix.length);
  return inside === rootManifest || inside.startsWith("src/");
}

export function gatedPackage(
  path: string,
  packages: readonly string[],
): string | undefined {
  return packages.find((folder) => gatedPackageFile(path, folder));
}

export function isGatedPath(
  path: string,
  packages: readonly string[],
): boolean {
  return path === rootManifest || gatedPackage(path, packages) !== undefined;
}
