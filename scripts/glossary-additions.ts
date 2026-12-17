import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  fileSizeLimit,
  fileSizeRecordedHitsFile,
  fileTokensAtCommit,
} from "./check-file-size.ts";
import {
  declarationMatchesWord,
  exportedAtBase,
  indexDeclarationsByKey,
  publicDeclarationsAtCommit,
} from "./public-declarations.ts";
import {
  contentPathList,
  publicSurfaceFile,
  readPublicSurface,
  recordedListSelection,
  repositoryNamePaths,
} from "./public-surface.ts";
import {
  gitInNamesCheck,
  mergeBaseOf,
  recordedHitsFile,
  recordedUnusedTermsFile,
  textAt,
} from "./glossary.ts";
import { plainWordsFile } from "./plain-words.ts";
type RecordedEntry = {
  readonly identity: string;
  readonly label: string;
  readonly size: number;
  readonly approved: string | undefined;
  readonly path?: string;
  readonly word?: string;
  readonly declaration?: string;
  readonly export?: string;
  readonly lifetime?: "standing" | "temporary";
};
type BaseAdmitter = (
  entry: RecordedEntry,
  before: ReadonlyMap<string, RecordedEntry>,
) => boolean;
type RecordedList = {
  readonly file: string;
  readonly gate: string;
  readonly repair: string;
  readonly entries: (file: string, text: string) => RecordedEntry[];
  readonly admittedAtBase?: (root: string, base: string) => BaseAdmitter;
  readonly movable?: true;
  readonly movedFrom?: string;
};

const namesRepair = "rename the path, or use or remove the term";
function refuse(file: string, shape: string): never {
  throw new Error(
    `${file} is not ${shape}, so the recorded lists check cannot read it. Repair: restore that shape, then run bun run check:names --against <base> again.`,
  );
}
function shaped(
  value: unknown,
  file: string,
  shape: string,
  keys?: readonly string[],
): Map<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return refuse(file, shape);
  const own = new Map<string, unknown>(Object.entries(value));
  if (keys !== undefined && [...own.keys()].some((key) => !keys.includes(key)))
    return refuse(file, shape);
  return own;
}
function approvalOf(
  own: ReadonlyMap<string, unknown>,
  file: string,
  shape: string,
): string | undefined {
  const approved = own.get("approved");
  if (approved !== undefined && typeof approved !== "string")
    return refuse(file, shape);
  return approved?.trim() === "" ? undefined : approved?.trim();
}
function arrayEntries(
  list: string,
  identity: readonly string[],
  fields: readonly string[],
  label: (own: ReadonlyMap<string, unknown>) => string,
): RecordedList["entries"] {
  const shape = `{ "${list}": [{ ${[...identity, ...fields].join(", ")}, approved? }] }`;
  const textFields = (own: ReadonlyMap<string, unknown>) =>
    Object.fromEntries(
      ["path", "word", "declaration", "export"].flatMap((key) => {
        const value = own.get(key);
        return typeof value === "string" && value !== "" ? [[key, value]] : [];
      }),
    );
  return (file, text) => {
    const entries = shaped(JSON.parse(text), file, shape, ["about", list]).get(
      list,
    );
    if (!Array.isArray(entries)) return refuse(file, shape);
    return entries.map((entry: unknown) => {
      const own = shaped(entry, file, shape, [
        ...identity,
        ...fields,
        "approved",
      ]);
      return {
        identity: JSON.stringify(identity.map((key) => own.get(key))),
        label: label(own),
        size: 1,
        approved: approvalOf(own, file, shape),
        ...textFields(own),
      };
    });
  };
}
const exportHits = (kind: string) =>
  arrayEntries("hits", ["path", "export"], ["reason"], (own) => {
    const name = own.get("export");
    return `a recorded ${kind} for ${String(own.get("path"))}${typeof name === "string" ? ` export ${name}` : ""}`;
  });
function countEntries(
  file: string,
  table: unknown,
  field: string,
  label: (key: string, kind: string) => string,
): RecordedEntry[] {
  const shape = `{ "<path>": { "<kind>": { count, approved? } } } in ${field}`;
  return [...shaped(table, file, shape)].flatMap(([key, kinds]) =>
    [...shaped(kinds, file, shape)].map(([kind, recorded]) => {
      const own = shaped(recorded, file, shape, ["count", "approved"]);
      const count = own.get("count");
      if (!Number.isSafeInteger(count) || Number(count) < 0)
        return refuse(file, shape);
      return {
        identity: JSON.stringify([field, key, kind]),
        label: label(key, kind),
        size: Number(count),
        approved: approvalOf(own, file, shape),
      };
    }),
  );
}
const healthFields = [
  "kind",
  "finding_counts",
  "identity_finding_counts",
  "runtime_coverage_findings",
  "target_keys",
  "approved",
  "file_lines_categories",
];
const healthShape = `{ ${healthFields.join(", ")}? } as fallow health --save-baseline writes it`;
function healthEntries(file: string, text: string): RecordedEntry[] {
  const own = shaped(JSON.parse(text), file, healthShape, healthFields);
  const arrays = ["runtime_coverage_findings", "target_keys"];
  const approvals = shaped(
    own.get("approved") ?? {},
    file,
    healthShape,
    arrays,
  );
  if (own.get("kind") !== "health") return refuse(file, healthShape);
  const keys = arrays.flatMap((field) => {
    const listed = own.get(field);
    const approved = shaped(approvals.get(field) ?? {}, file, healthShape);
    if (!Array.isArray(listed) || listed.some((key) => typeof key !== "string"))
      return refuse(file, healthShape);
    return listed.map((key: string) => ({
      identity: JSON.stringify([field, key]),
      label: `a recorded ${field} entry ${key}`,
      size: 1,
      approved: approvalOf(
        new Map([["approved", approved.get(key)]]),
        file,
        healthShape,
      ),
    }));
  });
  return [
    ...["identity_finding_counts", "finding_counts"].flatMap((field) =>
      countEntries(file, own.get(field), field, healthLabel),
    ),
    ...keys,
  ];
}
function healthLabel(key: string, kind: string): string {
  const [path = "", name] = key.split("\0");
  return `a recorded ${kind} hit for ${path}${name === undefined ? "" : ` ${name}`}`;
}
const utf8Strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function readCommittedFileIfPresent(
  root: string,
  base: string,
  file: string,
): string | undefined {
  const listed = gitInNamesCheck(root, ["ls-tree", base, "--", file]);
  if (listed.exitCode === 0 && listed.stdout.toString() === "")
    return undefined;
  const shown = gitInNamesCheck(root, ["show", `${base}:${file}`]);
  if (listed.exitCode !== 0 || shown.exitCode !== 0)
    throw new Error(
      `git cannot read ${file} at ${base}: ${[listed, shown].map((run) => run.stderr.toString().trim()).join(" ")} Repair: run git fsck, or fetch the base again, then run bun run check:names --against <base> again.`,
    );
  return utf8Strict.decode(shown.stdout);
}
function baseSurfaceText(root: string, base: string): string | undefined {
  const legacy = "tests/template/names-check/public-surface.json";
  return (
    readCommittedFileIfPresent(root, base, publicSurfaceFile) ??
    readCommittedFileIfPresent(root, base, legacy)
  );
}
function isSelectedAtBase(
  root: string,
  base: string,
  file: string,
  movedFrom: string | undefined,
): boolean {
  const surface = baseSurfaceText(root, base);
  if (surface === undefined) return false;
  const atBase = readPublicSurface(surface).recordedLists;
  return (
    atBase === undefined ||
    atBase.includes(file) ||
    (movedFrom !== undefined && atBase.includes(movedFrom))
  );
}
function baseDeclarationAdmitter(root: string, base: string): BaseAdmitter {
  const surfacePath = join(root, publicSurfaceFile);
  const surfaceText = existsSync(surfacePath)
    ? readFileSync(surfacePath, "utf8")
    : baseSurfaceText(root, base);
  if (surfaceText === undefined) return () => false;
  const byDeclaration = indexDeclarationsByKey(
    publicDeclarationsAtCommit(root, base, readPublicSurface(surfaceText)),
  );
  return (entry, before) => {
    if (
      entry.declaration === undefined ||
      entry.path === undefined ||
      entry.word === undefined
    )
      return false;
    if (
      [...before.values()].some(
        (earlier) =>
          earlier.declaration === undefined &&
          earlier.path === entry.path &&
          earlier.word === entry.word,
      )
    )
      return false;
    return declarationMatchesWord(
      byDeclaration,
      entry.path,
      entry.declaration,
      entry.word,
    );
  };
}

const recordedLists: readonly RecordedList[] = [
  contentPathList,
  {
    file: recordedHitsFile,
    movedFrom: "tests/template/names-check/recorded-hits.json",
    gate: "the names check",
    repair: namesRepair,
    movable: true,
    entries: arrayEntries(
      "hits",
      ["path", "word", "declaration"],
      ["reason"],
      (own) =>
        `a recorded hit for "${String(own.get("word"))}" in ${String(own.get("path"))}${own.get("declaration") === undefined ? "" : ` declaration ${String(own.get("declaration"))}`}`,
    ),
    admittedAtBase: baseDeclarationAdmitter,
  },
  {
    file: recordedUnusedTermsFile,
    movedFrom: "tests/template/names-check/recorded-unused-terms.json",
    gate: "the names check",
    repair: namesRepair,
    movable: true,
    entries: arrayEntries(
      "terms",
      ["term"],
      ["reason", "ticket"],
      (own) => `a recorded unused term "${String(own.get("term"))}"`,
    ),
  },
  {
    file: plainWordsFile,
    gate: "the names check",
    repair: "name it with a glossary word instead",
    entries: arrayEntries(
      "words",
      ["word"],
      ["reason"],
      (own) => `a plain word "${String(own.get("word"))}"`,
    ),
  },
  {
    file: "tests/template/standards/coverage-gaps-recorded-hits.json",
    gate: "the coverage gaps test",
    repair: "add a test that imports it",
    entries: exportHits("coverage gap"),
  },
  {
    file: fileSizeRecordedHitsFile,
    movedFrom: "scripts/file-size-recorded-hits.json",
    gate: "the file size check",
    repair: "bring the file within the limit",
    entries: (file, text) => {
      const shape = `{ "<path>": { lifetime: "standing", reason, approved? } | { lifetime: "temporary", reason, tokens, approved? } }`;
      return [...shaped(JSON.parse(text), file, shape)].map(([path, hit]) => {
        const own = shaped(hit, file, shape, [
          "lifetime",
          "reason",
          "tokens",
          "approved",
        ]);
        const lifetime = own.get("lifetime");
        const tokens = own.get("tokens");
        const identity = JSON.stringify([path, lifetime]);
        if (lifetime !== "standing" && lifetime !== "temporary")
          return refuse(file, shape);
        const size =
          lifetime === "standing"
            ? own.has("tokens")
              ? refuse(file, shape)
              : 1
            : typeof tokens === "number" &&
                Number.isSafeInteger(tokens) &&
                tokens > fileSizeLimit
              ? tokens
              : refuse(file, shape);
        return {
          identity,
          label: `a ${lifetime} recorded hit for ${path}`,
          size,
          path,
          lifetime,
          approved: approvalOf(own, file, shape),
        };
      });
    },
    admittedAtBase: (root, base) => (entry, before) => {
      if (entry.lifetime !== "temporary" || entry.path === undefined)
        return false;
      if (
        !before.has(entry.identity) &&
        [...before.values()].some((earlier) => earlier.path === entry.path)
      )
        return false;
      const baseTokens = fileTokensAtCommit(root, base, entry.path);
      return (
        baseTokens !== undefined &&
        baseTokens > fileSizeLimit &&
        entry.size <= baseTokens
      );
    },
  },
  {
    file: "recorded-hits/eslint-suppressions.json",
    movedFrom: "eslint-suppressions.json",
    gate: "lint",
    repair: "fix the lint error, since eslint --suppress-rule writes the entry",
    entries: (file, text) =>
      countEntries(
        file,
        JSON.parse(text),
        "recorded-hits/eslint-suppressions.json",
        (path, rule) => `a recorded ${rule} hit for ${path}`,
      ),
  },
  {
    file: "recorded-hits/fallow-health.json",
    movedFrom: "fallow-health-recorded-hits.json",
    gate: "the Fallow health audit",
    repair:
      "simplify the function or split the file, since fallow health --save-baseline writes the entry. A runtime_coverage_findings or target_keys entry takes its approval in the top-level approved object, under its field and keyed by the entry",
    entries: healthEntries,
  },
  {
    file: "recorded-hits/fallow-test-only-exports.json",
    gate: "Fallow's production pass",
    repair: "use it in production code, move it into its test, or delete it",
    entries: exportHits("test-only export"),
    admittedAtBase: exportedAtBase,
  },
  {
    file: "recorded-hits/flaky-tests.json",
    gate: "the flaky-test hunt",
    repair:
      "fix the flaky test's root cause, then run bun src/cli.ts tests flaky record --all to drop it",
    entries: arrayEntries(
      "tests",
      ["package", "file", "name"],
      ["reason"],
      (own) =>
        `a recorded flaky test ${String(own.get("package"))} ${String(own.get("file"))} > ${String(own.get("name"))}`,
    ),
  },
];

export const recordedListFiles: readonly string[] = recordedLists.map(
  ({ file }) => file,
);

function widenings(
  { file, gate, repair, entries, admittedAtBase }: RecordedList,
  root: string,
  baseCommit: string,
  base: string | undefined,
  current: string | undefined,
  revision: string,
): string[] {
  const before = new Map(
    (base === undefined ? [] : entries(file, base)).map((entry) => [
      entry.identity,
      entry,
    ]),
  );
  const fix = `Repair: remove it (${repair}); or, if it must stay, make a reviewed change that gives the entry an "approved" field naming the ticket or pull request that agreed it, with its reason.`;
  let cachedAdmit: BaseAdmitter | undefined;
  const admitAtBase: BaseAdmitter =
    admittedAtBase === undefined
      ? () => false
      : (entry, prior) => {
          cachedAdmit ??= admittedAtBase(root, baseCommit);
          return cachedAdmit(entry, prior);
        };
  return (current === undefined ? [] : entries(file, current)).flatMap(
    (entry) => {
      const earlier = before.get(entry.identity);
      if (earlier !== undefined && entry.size <= earlier.size) return [];
      if (entry.approved !== undefined && entry.approved !== earlier?.approved)
        return [];
      if (admitAtBase(entry, before)) return [];
      return [
        earlier === undefined
          ? `${file} adds ${entry.label}, which ${revision} does not record, so this change widens what ${gate} admits. ${fix}`
          : `${file} raises ${entry.label} from ${earlier.size} to ${entry.size}, above what ${revision} records, so this change widens what ${gate} admits. ${fix}`,
      ];
    },
  );
}
function baseText(
  root: string,
  base: string,
  { file, movable, movedFrom }: RecordedList,
): string | undefined {
  const atBase =
    readCommittedFileIfPresent(root, base, file) ??
    (movedFrom === undefined
      ? undefined
      : readCommittedFileIfPresent(root, base, movedFrom));
  if (atBase !== undefined || movable !== true) return atBase;
  const unnamed = repositoryNamePaths(root, false, [file]).length === 0;
  return textAt(root, base, file, unnamed);
}

export function recordedAdditionProblems(
  root: string,
  revision: string,
  currentText: (path: string) => string | undefined,
): string[] {
  const base = mergeBaseOf(root, revision);
  const policy = join(root, publicSurfaceFile);
  const current = existsSync(policy)
    ? readPublicSurface(readFileSync(policy, "utf8")).recordedLists
    : undefined;
  const selected = recordedListSelection(current, recordedLists);
  return recordedLists
    .filter(
      ({ file, movedFrom }) =>
        selected === undefined ||
        selected.includes(file) ||
        (movedFrom !== undefined && selected.includes(movedFrom)) ||
        isSelectedAtBase(root, base, file, movedFrom),
    )
    .flatMap((recorded) =>
      widenings(
        recorded,
        root,
        base,
        baseText(root, base, recorded),
        currentText(recorded.file),
        revision,
      ),
    );
}
