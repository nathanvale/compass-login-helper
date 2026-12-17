import { join, resolve } from "node:path";
import { runFallowHealthAtBaseSettings } from "./fallow-health-at-base-settings.ts";
import {
  compareRecordedHealthGrowth,
  type HealthCountEntry,
  type RecordedHealthHits,
} from "./recorded-health-growth.ts";
import {
  type CommittedText,
  compareRecordedHitKeys,
} from "./recorded-hit-keys.ts";
import {
  type GitReadResult,
  readCommittedFile,
  readCommittedWithFallback,
  readRenames,
  resolveCommit,
} from "./recorded-hits-git.ts";
import {
  asPlainObject,
  listEntriesInOrder,
  parseJsonValue,
} from "./recorded-hits-json.ts";
import { type EntryRefusal, refusalOf, runEntry } from "./refusal-entry.ts";

type Options = {
  readonly base: string;
  readonly head: string;
  readonly root: string;
  readonly fallow: string;
};
type CountTable = Map<string, Map<string, HealthCountEntry>>;

const DEAD_CODE_FILE = "recorded-hits/fallow-dead-code.json";
const DUPES_FILE = "recorded-hits/fallow-duplicates.json";
const APPROVALS_FILE = "recorded-hits/fallow-approvals.json";
const HEALTH_FILE = "recorded-hits/fallow-health.json";
const ESLINT_FILE = "recorded-hits/eslint-suppressions.json";
const HEALTH_KEYS = [
  "kind",
  "finding_counts",
  "identity_finding_counts",
  "runtime_coverage_findings",
  "target_keys",
  "approved",
  "file_lines_categories",
] as const;
const UNREAD_HEALTH_KEYS = new Set(["approved", "file_lines_categories"]);
const KNOWN_FLAGS = new Set(["--base", "--head", "--root", "--fallow"]);

function fail(message: string): never {
  throw new Error(message);
}

function unwrapGit<T>(result: GitReadResult<T>): T {
  if (result.kind === "error") return fail(result.message);
  return result.value;
}

function failRecordedFormat(where: string, shape: string): never {
  return fail(
    `${where} is not ${shape}, so the recorded health sizes check cannot read it. Repair: restore that shape, then run this check again.`,
  );
}

function parseJsonStrict(text: string, where: string): unknown {
  const parsed = parseJsonValue(text);
  if (parsed.kind === "invalid") {
    return fail(
      `${where} is not valid JSON: ${parsed.detail}. Repair: restore valid JSON, then run this check again.`,
    );
  }
  return parsed.value;
}

function requireOwnMap(
  value: unknown,
  where: string,
  shape: string,
  allowedKeys?: readonly string[],
): ReadonlyMap<string, unknown> {
  const own = asPlainObject(value);
  if (
    own === undefined ||
    (allowedKeys !== undefined &&
      [...own.keys()].some((key) => !allowedKeys.includes(key)))
  ) {
    return failRecordedFormat(where, shape);
  }
  return own;
}

function toCommittedText(raw: string | undefined): CommittedText {
  return raw === undefined
    ? { kind: "absent" }
    : { kind: "present", text: raw };
}

function parseCountEntry(
  value: unknown,
  where: string,
  shape: string,
): HealthCountEntry {
  const own = requireOwnMap(value, where, shape, ["count", "approved"]);
  const count = own.get("count");
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    return failRecordedFormat(where, shape);
  }
  const approved = own.get("approved");
  if (approved !== undefined && typeof approved !== "string") {
    return failRecordedFormat(where, shape);
  }
  const trimmed = approved?.trim();
  return { count, approved: trimmed === "" ? undefined : trimmed };
}

function parseCountTable(
  value: unknown,
  where: string,
  shape: string,
): CountTable {
  const table: CountTable = new Map();
  for (const [key, kindsValue] of requireOwnMap(value, where, shape)) {
    const kinds = new Map<string, HealthCountEntry>();
    for (const [kind, record] of requireOwnMap(kindsValue, where, shape)) {
      kinds.set(kind, parseCountEntry(record, where, shape));
    }
    table.set(key, kinds);
  }
  return table;
}

function parseHealthHits(text: string, revision: string): RecordedHealthHits {
  const where = `${HEALTH_FILE} at ${revision}`;
  const keyList = HEALTH_KEYS.map((key) =>
    UNREAD_HEALTH_KEYS.has(key) ? `${key}?` : key,
  ).join(", ");
  const shape = `{ ${keyList} } as fallow health --baseline-mode identity --save-baseline writes it`;
  const own = requireOwnMap(
    parseJsonStrict(text, where),
    where,
    shape,
    HEALTH_KEYS,
  );
  if (own.get("kind") !== "health") return failRecordedFormat(where, shape);
  const rawCounts = own.get("finding_counts");
  const findingCounts =
    rawCounts === undefined
      ? undefined
      : parseCountTable(rawCounts, where, shape);
  for (const field of ["runtime_coverage_findings", "target_keys"]) {
    const list = own.get(field);
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) {
      return failRecordedFormat(where, shape);
    }
  }
  const identities = own.get("identity_finding_counts");
  if (identities === undefined) {
    if (findingCounts !== undefined && findingCounts.size > 0) {
      return failRecordedFormat(where, shape);
    }
    return { findingCounts: findingCounts ?? new Map(), identities: new Map() };
  }
  return {
    findingCounts: findingCounts ?? new Map(),
    identities: parseCountTable(identities, where, shape),
  };
}

function compareHealthSizes(
  options: Options,
  baseSha: string,
  headSha: string,
  renames: ReadonlyMap<string, string>,
): readonly string[] {
  const baseText = unwrapGit(
    readCommittedWithFallback(
      options.root,
      options.base,
      HEALTH_FILE,
      "fallow-health-recorded-hits.json",
    ),
  );
  const headText = unwrapGit(
    readCommittedFile(options.root, options.head, HEALTH_FILE),
  );
  const baseHealth =
    baseText === undefined
      ? undefined
      : parseHealthHits(baseText, options.base);
  const headHealth =
    headText === undefined
      ? undefined
      : parseHealthHits(headText, options.head);
  const identities = listEntriesInOrder(baseHealth?.identities)
    .filter(([, kinds]) => [...kinds.values()].some((entry) => entry.count > 0))
    .map(([identity]) => identity);
  const measured =
    baseHealth === undefined || identities.length === 0
      ? undefined
      : runFallowHealthAtBaseSettings(options, baseSha, headSha);
  const outputs =
    measured === undefined
      ? undefined
      : {
          baseSha,
          headSha,
          baseOutput: measured.base,
          headOutput: measured.head,
          identities,
        };
  const growth = compareRecordedHealthGrowth({
    baseRevision: options.base,
    headRevision: options.head,
    baseHealth,
    headHealth,
    outputs,
    renames,
  });
  switch (growth.kind) {
    case "admitted":
      return [];
    case "refused":
      return growth.refusals;
    case "malformed":
      return fail(growth.message);
    default: {
      const unhandled: never = growth;
      return unhandled;
    }
  }
}

function compareFallowKeys(
  options: Options,
  renames: ReadonlyMap<string, string>,
): readonly string[] {
  const readOne = (rev: string, file: string, legacy?: string): CommittedText =>
    toCommittedText(
      unwrapGit(readCommittedWithFallback(options.root, rev, file, legacy)),
    );
  const readSet = (rev: string, legacy: boolean) => ({
    deadCode: readOne(
      rev,
      DEAD_CODE_FILE,
      legacy ? "fallow-dead-code-recorded-hits.json" : undefined,
    ),
    dupes: readOne(
      rev,
      DUPES_FILE,
      legacy ? "fallow-duplicates-recorded-hits.json" : undefined,
    ),
    approvals: toCommittedText(
      unwrapGit(readCommittedFile(options.root, rev, APPROVALS_FILE)),
    ),
  });
  const result = compareRecordedHitKeys({
    renames,
    base: readSet(options.base, true),
    head: readSet(options.head, false),
  });
  if (result.kind === "admitted") return [];
  if (result.kind === "malformed")
    fail(
      `${result.problems.join("; ")}. Repair: fix each reported JSON or field error above, then run this check again.`,
    );
  const missingApprovalKeys: string[] = [];
  const messages: string[] = [];
  for (const refusal of result.refusals) {
    const file = refusal.file === "dead-code" ? DEAD_CODE_FILE : DUPES_FILE;
    switch (refusal.kind) {
      case "new-key":
        messages.push(
          `${file}: ${refusal.key} is new since ${options.base}. Repair: fix the finding; if the hit moved, check git diff --find-renames --diff-filter=R ${options.base} ${options.head} and re-key it by path substitution only; if it is new, add a Recorded-hit approval under "${refusal.file}" in ${APPROVALS_FILE} as "${refusal.key}": { "ticket": <number>, "reason": "<why>", "owner": "<who>" }, then run this check again.`,
        );
        break;
      case "missing-approvals-file":
        missingApprovalKeys.push(`${refusal.file}: ${refusal.key}`);
        break;
      case "orphan-approval":
        messages.push(
          `${APPROVALS_FILE}: ${refusal.file} approval "${refusal.key}" is an orphan because that key is not in the head recorded hits. Repair: remove "${refusal.key}" from ${APPROVALS_FILE}, then run this check again.`,
        );
        break;
      case "approval-removed":
        messages.push(
          `${APPROVALS_FILE}: ${refusal.file} approval "${refusal.key}" was removed while its recorded hit is still present. Repair: restore the Recorded-hit approval for "${refusal.key}" under "${refusal.file}" in ${APPROVALS_FILE}, or fix the finding and remove its key from ${file}, then run this check again.`,
        );
        break;
      default: {
        const unhandled: never = refusal.kind;
        return unhandled;
      }
    }
  }
  if (missingApprovalKeys.length > 0) {
    messages.push(
      `${APPROVALS_FILE} is absent while new recorded hits were added (${missingApprovalKeys.join(", ")}). Repair: add ${APPROVALS_FILE} with { "dead-code": {}, "dupes": {} } and a Recorded-hit approval ("<key>": { "ticket": <number>, "reason": "<why>", "owner": "<who>" }) for each key listed above, then run this check again.`,
    );
  }
  return messages;
}

function suppressionRefusalFor(
  file: string,
  rule: string,
  headEntry: HealthCountEntry,
  baseEntry: HealthCountEntry | undefined,
  options: Options,
): string | undefined {
  const baseCount = baseEntry?.count ?? 0;
  if (
    headEntry.count <= baseCount ||
    (headEntry.approved !== undefined &&
      headEntry.approved !== baseEntry?.approved)
  ) {
    return undefined;
  }
  const shrink =
    baseCount === 0
      ? "fix the lint error and remove the suppression"
      : `fix the lint error to shrink the count to ${baseCount} or fewer`;
  return `${ESLINT_FILE}: ${file} rule ${rule} suppression count grew from ${baseCount} at ${options.base} to ${headEntry.count} at ${options.head}. Repair: ${shrink}, or make a reviewed change that gives its entry in ${ESLINT_FILE} a new "approved" field naming the ticket or pull request and its reason, then run this check again.`;
}

function compareEslintSuppressions(
  options: Options,
  renames: ReadonlyMap<string, string>,
): readonly string[] {
  const headText = unwrapGit(
    readCommittedFile(options.root, options.head, ESLINT_FILE),
  );
  if (headText === undefined) return [];
  const load = (text: string, revision: string): CountTable =>
    parseCountTable(
      parseJsonStrict(text, `${ESLINT_FILE} at ${revision}`),
      `${ESLINT_FILE} at ${revision}`,
      '{ "<path>": { "<rule>": { count, approved? } } }',
    );
  const baseText = unwrapGit(
    readCommittedWithFallback(
      options.root,
      options.base,
      ESLINT_FILE,
      "eslint-suppressions.json",
    ),
  );
  const baseTable =
    baseText === undefined ? undefined : load(baseText, options.base);
  const reverseRenames = new Map<string, string>(
    [...renames].map(([oldPath, newPath]) => [newPath, oldPath]),
  );
  return listEntriesInOrder(load(headText, options.head)).flatMap(
    ([file, rules]) =>
      listEntriesInOrder(rules).flatMap(
        ([rule, headEntry]) =>
          suppressionRefusalFor(
            file,
            rule,
            headEntry,
            baseTable?.get(reverseRenames.get(file) ?? file)?.get(rule),
            options,
          ) ?? [],
      ),
  );
}

function parseArguments(
  args: readonly string[],
  defaultRoot: string,
): Options | undefined {
  if (args.length === 0 || args.length % 2 !== 0) return undefined;
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const [flag = "", value = ""] = [args[index], args[index + 1]];
    if (
      !KNOWN_FLAGS.has(flag) ||
      flags.has(flag) ||
      value === "" ||
      value.startsWith("-")
    ) {
      return undefined;
    }
    flags.set(flag, value);
  }
  const base = flags.get("--base");
  if (base === undefined) return undefined;
  const root = resolve(flags.get("--root") ?? defaultRoot);
  return {
    base,
    head: flags.get("--head") ?? "HEAD",
    root,
    fallow: resolve(
      flags.get("--fallow") ?? join(root, "node_modules/.bin/fallow"),
    ),
  };
}

const healthSizesRefusal: EntryRefusal = {
  check: "check-recorded-health-sizes",
  repair:
    "resolve the git or file error the message names, then run bun run check:recorded-health-sizes -- --base <revision> again from the repository root.",
  exitCode: 2,
};

function main(args: readonly string[], defaultRoot: string): number {
  const options = parseArguments(args, defaultRoot);
  if (options === undefined) {
    process.stderr.write(
      "Usage: bun scripts/check-recorded-health-sizes.ts --base <revision> [--head <revision>] [--root <folder>] [--fallow <path>]. Repair: pass --base <revision>, then run this check again.\n",
    );
    return 2;
  }
  try {
    const baseSha = unwrapGit(resolveCommit(options.root, options.base));
    const headSha = unwrapGit(resolveCommit(options.root, options.head));
    const renames = unwrapGit(readRenames(options.root, baseSha, headSha));
    const refusals = [
      ...compareFallowKeys(options, renames),
      ...compareHealthSizes(options, baseSha, headSha, renames),
      ...compareEslintSuppressions(options, renames),
    ];
    if (refusals.length === 0) return 0;
    process.stderr.write(`${refusals.join("\n")}\n`);
    return 1;
  } catch (error) {
    process.stderr.write(`${refusalOf(error, healthSizesRefusal)}\n`);
    return 2;
  }
}

if (import.meta.main)
  await runEntry(healthSizesRefusal, () =>
    main(process.argv.slice(2), process.cwd()),
  );
