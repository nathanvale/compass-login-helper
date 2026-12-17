import { relative, resolve } from "node:path";
import { type ContentPath, matchesSurface } from "./surface-match.ts";

export type PathItem = {
  readonly path: string;
  readonly isFile: boolean;
};

export type RenamePair = {
  readonly from: string;
  readonly to: string;
};

function recordStatus(
  status: string,
  first: string,
  second: string,
  added: string[],
  renames: RenamePair[],
): void {
  if (status.startsWith("R")) renames.push({ from: first, to: second });
  else if (status.startsWith("A")) added.push(first);
  else if (status.startsWith("C")) added.push(second);
}

export function parseNameStatus(fields: readonly string[]): {
  added: string[];
  renames: RenamePair[];
} {
  const added: string[] = [];
  const renames: RenamePair[] = [];
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] ?? "";
    const hasSecond = status.startsWith("R") || status.startsWith("C");
    const first = fields[index + 1] ?? "";
    const second = fields[index + 2] ?? "";
    recordStatus(status, first, second, added, renames);
    index += hasSecond ? 3 : 2;
  }
  return { added, renames };
}

export function keptByRenames(renames: readonly RenamePair[]): Set<string> {
  const kept = new Set<string>();
  for (const { from, to } of renames) {
    const fromParts = from.split("/");
    const toParts = to.split("/");
    const fromFolders = new Set(fromParts.slice(0, -1));
    if (fromParts.at(-1) === toParts.at(-1)) kept.add(to);
    for (let end = 1; end < toParts.length; end += 1) {
      if (fromFolders.has(toParts[end - 1] ?? ""))
        kept.add(toParts.slice(0, end).join("/"));
    }
  }
  return kept;
}

function itemsFromFiles(files: readonly string[]): PathItem[] {
  const items = new Map<string, boolean>();
  for (const file of files) {
    const parts = file.split("/");
    for (let end = 1; end <= parts.length; end += 1) {
      const path = parts.slice(0, end).join("/");
      const isFile = end === parts.length;
      if (!items.has(path) || !isFile) items.set(path, isFile);
    }
  }
  return [...items].map(([path, isFile]) => ({ path, isFile }));
}

export function newPathItems(
  added: readonly string[],
  renames: readonly RenamePair[],
  earlier: ReadonlySet<string>,
): PathItem[] {
  return itemsFromFiles([...added, ...renames.map(({ to }) => to)]).filter(
    ({ path }) => !earlier.has(path),
  );
}

function pathInside(tree: string, absolute: string): string | undefined {
  const path = relative(tree, absolute);
  return /^(?:\.\.(?:\/|$)|\/|$)/.test(path) ? undefined : path;
}

export function patchMoves(
  tool: unknown,
  input: ReadonlyMap<string, unknown>,
  from: string,
  tree: string,
): RenamePair[] {
  if (tool !== "apply_patch") return [];
  const patch = input.get("command");
  if (typeof patch !== "string") return [];
  const moves: RenamePair[] = [];
  let updated: string | undefined;
  for (const line of patch.split("\n")) {
    const updateMatch = /^\*\*\* Update File: (.+?)\s*$/.exec(line);
    if (updateMatch !== null) {
      updated = updateMatch[1];
      continue;
    }
    const moveMatch = /^\*\*\* Move to: (.+?)\s*$/.exec(line);
    if (moveMatch !== null && updated !== undefined) {
      const fromPath = pathInside(tree, resolve(from, updated));
      const toPath = pathInside(tree, resolve(from, moveMatch[1] ?? ""));
      if (fromPath !== undefined && toPath !== undefined)
        moves.push({ from: fromPath, to: toPath });
      updated = undefined;
      continue;
    }
    if (line.startsWith("*** ")) updated = undefined;
  }
  return moves;
}

function foldersAbove(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, end) => parts.slice(0, end + 1).join("/"));
}

function withoutContentNames(
  paths: readonly string[],
  contentPaths: readonly ContentPath[],
): string[] {
  if (contentPaths.length === 0) return [...paths];
  const folders = new Set(paths.flatMap(foldersAbove));
  const skipped = new Set(
    paths
      .filter(
        (path) => !folders.has(path) && matchesSurface(path, contentPaths),
      )
      .flatMap((path) => [path, ...foldersAbove(path)]),
  );
  return paths.filter((path) => !skipped.has(path));
}

export function judgedNames(
  paths: readonly string[],
  contentPaths: readonly ContentPath[],
  renamed: ReadonlySet<string>,
): string[] {
  const judged = withoutContentNames(paths, contentPaths);
  const roots = new Set(contentPaths.map((pattern) => pattern.split("/")[0]));
  const above = judged.flatMap((path) =>
    roots.has(path.split("/")[0]) ? foldersAbove(path) : [],
  );
  return [...new Set([...judged, ...above])].filter(
    (path) => !renamed.has(path),
  );
}
