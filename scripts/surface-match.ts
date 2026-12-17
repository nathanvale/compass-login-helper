export const publicSurfaceFile = "public-surface.json";

export type ContentPath = string & { readonly __brand: "ContentPath" };

export type PublicSurface = {
  readonly exports: readonly string[];
  readonly consumedExports: readonly string[];
  readonly importers: readonly string[];
  readonly templateDeclarations?: readonly string[];
  readonly templatePaths?: readonly string[];
  readonly recordedLists?: readonly string[];
  readonly contentPaths?: readonly ContentPath[];
};

export function matchesSurface(
  path: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) => new Bun.Glob(pattern).match(path));
}

export function splitWords(text: string): string[] {
  return text
    .normalize("NFC")
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
}

type CodeSurface = Pick<
  PublicSurface,
  "exports" | "consumedExports" | "importers"
>;

const contentPathExample = '"wiki/**/*.md"';
const contentPathCharacters = /^[A-Za-z0-9._\-*?/]+$/;
const notLiteral = /[^A-Za-z0-9._-]/;
const reservedFolders = new Set([
  "src",
  "scripts",
  "tests",
  "config",
  "docs",
  "packages",
  "recorded-hits",
]);
const codeExtensions = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
]);

function literalTail(segment: string): string {
  return (segment.split(notLiteral).at(-1) ?? "").toLowerCase();
}

const contentPathRules: readonly (readonly [
  (segments: readonly string[], pattern: string) => boolean,
  string,
])[] = [
  [
    (segments, pattern) =>
      !contentPathCharacters.test(pattern) ||
      segments.some((part) => part === "" || part === "." || part === ".."),
    `uses glob syntax the names check cannot prove free of code. Repair: write it with only letters, digits, -, _ and . in names, the * and ? wildcards, and / between folders, with no empty, . or .. folder, such as ${contentPathExample}.`,
  ],
  [
    ([folder = "", ...rest]) =>
      rest.length === 0 ||
      notLiteral.test(folder) ||
      folder.startsWith(".") ||
      reservedFolders.has(folder.toLowerCase()),
    `does not start in a content folder, so it could match code, config or repository docs. Repair: start it with the literal name of the folder that holds the content, not src, scripts, tests, config, docs, packages, recorded-hits or a dot folder, such as ${contentPathExample}.`,
  ],
  [
    (segments) => {
      const tail = literalTail(segments.at(-1) ?? "");
      const extension = /\.([\p{L}\p{N}]+)$/u.exec(tail)?.[1];
      return extension === undefined || codeExtensions.has(extension);
    },
    `does not end in a literal non-code file extension, so it could match a .ts, .tsx, .js, .mjs or .cjs file. Repair: end it with the content's file extension, such as ${contentPathExample}.`,
  ],
];

function contentPathRefusal(pattern: string): string | undefined {
  const segments = pattern.split("/");
  return contentPathRules.find(([breaks]) => breaks(segments, pattern))?.[1];
}

function isContentPath(pattern: string): pattern is ContentPath {
  return contentPathRefusal(pattern) === undefined;
}

function couldShareFile(content: string, surface: string): boolean {
  if (surface.includes("!")) return true;
  const [contentFolder = ""] = content.split("/");
  const segments = surface.split("/");
  const [folder = ""] = segments;
  if (!notLiteral.test(folder) && folder.toLowerCase() !== contentFolder)
    return false;
  const tail = literalTail(segments.at(-1) ?? "");
  const contentTail = literalTail(content.split("/").at(-1) ?? "");
  return tail.endsWith(contentTail) || contentTail.endsWith(tail);
}

function contentPathOf(
  entry: unknown,
  index: number,
  code: CodeSurface,
): ContentPath {
  const where = `${publicSurfaceFile}: contentPaths[${index}]`;
  if (typeof entry !== "string" || entry.trim() === "")
    throw new Error(
      `${where} is not a non-empty string. Repair: write it as a glob pattern such as ${contentPathExample}, or remove it.`,
    );
  if (!isContentPath(entry))
    throw new Error(`${where} "${entry}" ${contentPathRefusal(entry) ?? ""}`);
  for (const field of ["exports", "consumedExports", "importers"] as const)
    for (const pattern of code[field])
      if (couldShareFile(entry.toLowerCase(), pattern))
        throw new Error(
          `${where} "${entry}" could match a file that the ${field} pattern "${pattern}" selects. Repair: narrow the content path or that pattern so no file can match both.`,
        );
  return entry;
}

export function contentPathsOf(
  list: unknown,
  code: Pick<PublicSurface, "exports" | "consumedExports" | "importers">,
): readonly ContentPath[] {
  if (!Array.isArray(list))
    throw new Error(
      `${publicSurfaceFile}: "contentPaths" is not an array of glob patterns. Repair: write it as an array such as [${contentPathExample}], or remove it.`,
    );
  return list.map((entry: unknown, index) => contentPathOf(entry, index, code));
}
