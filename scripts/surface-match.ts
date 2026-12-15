export const publicSurfaceFile = "public-surface.json";

export type PublicSurface = {
  readonly exports: readonly string[];
  readonly consumedExports: readonly string[];
  readonly importers: readonly string[];
  readonly templateDeclarations?: readonly string[];
  readonly templatePaths?: readonly string[];
  readonly recordedLists?: readonly string[];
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
