const fallowConfigFile = ".fallowrc.json";
const unchangedRename = "R100";

type EntryKind =
  | "ignorePatterns"
  | "entry"
  | "boundaries.coverage.allowUnmatched";
const entryKinds: readonly EntryKind[] = [
  "ignorePatterns",
  "entry",
  "boundaries.coverage.allowUnmatched",
];

export type MovedEntries = ReadonlyMap<string, ReadonlySet<string>>;

type RevisionTree = {
  readonly config: unknown;
  readonly files: readonly string[];
};
type GitRead = (args: readonly string[]) => {
  readonly stdout: string;
  readonly code: number;
};

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.entries(value).find(([key]) => key === name)?.[1]
    : undefined;
}

function patternsOf(config: unknown, kind: EntryKind): readonly string[] {
  const value = kind.split(".").reduce(field, config);
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function matching(pattern: string, files: readonly string[]): string[] {
  const glob = new Bun.Glob(pattern);
  return files.filter((file) => glob.match(file));
}

function folderSwaps(source: string, destination: string): [string, string][] {
  const was = source.split("/");
  const now = destination.split("/");
  const swaps: [string, string][] = [];
  for (let kept = 1; kept <= Math.min(was.length, now.length); kept += 1) {
    if (was.at(-kept) !== now.at(-kept)) break;
    const folder = (parts: string[]) =>
      parts
        .slice(0, parts.length - kept)
        .map((part) => `${part}/`)
        .join("");
    swaps.push([folder(was), folder(now)]);
  }
  return swaps;
}

function keepsShape(
  from: string,
  to: string,
  moves: readonly (readonly [string, string | undefined])[],
): boolean {
  return moves.some(
    ([source, destination]) =>
      destination !== undefined &&
      folderSwaps(source, destination).some(
        ([was, now]) =>
          from.startsWith(was) && to === `${now}${from.slice(was.length)}`,
      ),
  );
}

function isMove(
  from: string,
  to: string,
  before: RevisionTree,
  after: RevisionTree,
  renames: ReadonlyMap<string, string>,
): boolean {
  const moves = matching(from, before.files).map(
    (file) => [file, renames.get(file)] as const,
  );
  const destinations = new Set(moves.map(([, destination]) => destination));
  const matched = matching(to, after.files);
  return (
    keepsShape(from, to, moves) &&
    matched.length === destinations.size &&
    matched.every((file) => destinations.has(file))
  );
}

function movedEntries(
  before: RevisionTree,
  after: RevisionTree,
  renames: ReadonlyMap<string, string>,
): MovedEntries {
  const entries = new Map<string, Set<string>>();
  for (const kind of entryKinds) {
    const was = patternsOf(before.config, kind);
    const now = patternsOf(after.config, kind);
    const removed = was.filter((pattern) => !now.includes(pattern));
    for (const pattern of now.filter((item) => !was.includes(item))) {
      const from = removed.findIndex((old) =>
        isMove(old, pattern, before, after, renames),
      );
      if (from < 0) continue;
      removed.splice(from, 1);
      entries.set(kind, (entries.get(kind) ?? new Set()).add(pattern));
    }
  }
  return entries;
}

function parseConfig(text: string): unknown {
  try {
    return Bun.JSONC.parse(text);
  } catch {
    return undefined;
  }
}

function revisionTree(git: GitRead, rev: string): RevisionTree | undefined {
  const files = git(["ls-tree", "-r", "-z", "--name-only", rev]);
  const config = git(["show", `${rev}:${fallowConfigFile}`]);
  if (files.code !== 0 || config.code !== 0) return undefined;
  return {
    config: parseConfig(config.stdout),
    files: files.stdout.split("\0").filter(Boolean),
  };
}

function unchangedRenames(
  git: GitRead,
  base: string,
  head: string,
): ReadonlyMap<string, string> {
  const diff = git([
    "diff",
    "-M",
    "--diff-filter=R",
    "--name-status",
    "-z",
    base,
    head,
  ]);
  const renames = new Map<string, string>();
  if (diff.code !== 0) return renames;
  const fields = diff.stdout.split("\0");
  for (let at = 0; at + 2 < fields.length; at += 3) {
    const [status, from, to] = fields.slice(at, at + 3);
    if (status === unchangedRename && from && to) renames.set(from, to);
  }
  return renames;
}

export function readMovedEntries(
  git: GitRead,
  base: string,
  head: string,
): MovedEntries {
  const before = revisionTree(git, base);
  const after = revisionTree(git, head);
  if (!before || !after) return new Map();
  return movedEntries(before, after, unchangedRenames(git, base, head));
}
