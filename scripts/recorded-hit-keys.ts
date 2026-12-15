import {
  asPlainObject,
  byCodeUnit,
  parseJsonRecord,
  parseRecordedTextList,
} from "./recorded-hits-json.ts";

export type CommittedText =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly text: string };
export type RecordedHitTexts = {
  readonly deadCode: CommittedText;
  readonly dupes: CommittedText;
  readonly approvals: CommittedText;
};
export type RecordedHitKind = "dead-code" | "dupes";
export type RefusalKind =
  | "new-key"
  | "orphan-approval"
  | "missing-approvals-file"
  | "approval-removed";
export type Refusal = {
  readonly kind: RefusalKind;
  readonly file: RecordedHitKind;
  readonly key: string;
};
export type RecordedHitKeyResult =
  | { readonly kind: "admitted" }
  | {
      readonly kind: "refused";
      readonly refusals: readonly [Refusal, ...Refusal[]];
    }
  | {
      readonly kind: "malformed";
      readonly problems: readonly [string, ...string[]];
    };

type RecordedHitKey = string & { readonly __brand: "RecordedHitKey" };
type RecordedHitApproval = {
  readonly ticket: number;
  readonly reason: string;
  readonly owner: string;
};
type ApprovalMap = ReadonlyMap<RecordedHitKey, RecordedHitApproval>;
type RenameMap = ReadonlyMap<string, string>;
type ParsedApprovals = {
  readonly deadCode: ApprovalMap;
  readonly dupes: ApprovalMap;
};
type ParsedDupes = {
  readonly cloneGroups: readonly RecordedHitKey[];
  readonly cloneFingerprints: readonly RecordedHitKey[];
  readonly normalizedCloneFingerprints: readonly RecordedHitKey[];
};
type KeyOutcome =
  | { readonly kind: "admitted-by-base" }
  | { readonly kind: "admitted-by-approval" }
  | { readonly kind: "refused"; readonly refusal: Refusal }
  | { readonly kind: "orphan-approval"; readonly refusal: Refusal };

const DEAD_CODE_FILE = "recorded-hits/fallow-dead-code.json";
const DUPES_FILE = "recorded-hits/fallow-duplicates.json";
const APPROVALS_FILE = "recorded-hits/fallow-approvals.json";
const APPROVAL_FIELDS = new Set(["ticket", "reason", "owner"]);
const DUPES_FIELDS = new Set([
  "kind",
  "clone_groups",
  "clone_fingerprints",
  "normalized_clone_fingerprints",
]);

function isRecordedHitKey(value: string): value is RecordedHitKey {
  return value.length > 0;
}

function parseJsonObject(
  source: CommittedText,
  file: string,
  label: string,
  shape: string,
  problems: string[],
) {
  if (source.kind === "absent") return undefined;
  const where = `${file} (${label})`;
  const own = parseJsonRecord(source.text, where, shape, problems);
  return own === undefined ? undefined : { where, own };
}

const parseKeys = (
  value: unknown,
  where: string,
  field: string,
  problems: string[],
): readonly RecordedHitKey[] =>
  parseRecordedTextList(value, where, field, problems).filter(isRecordedHitKey);

function parseDeadCode(
  source: CommittedText,
  label: string,
  problems: string[],
): readonly RecordedHitKey[] {
  const shape = 'a JSON object with "kind": "dead-code"';
  const obj = parseJsonObject(source, DEAD_CODE_FILE, label, shape, problems);
  if (obj === undefined) return [];
  const { where, own } = obj;
  if (own.get("kind") !== "dead-code") {
    problems.push(`${where} must be ${shape}`);
    return [];
  }
  const keys: RecordedHitKey[] = [];
  for (const [field, value] of own) {
    if (field === "kind") continue;
    if (field === "identity") {
      if (typeof value !== "string")
        problems.push(`${where}: field "identity" must be a string`);
    } else if (field === "analysis_identity") {
      if (asPlainObject(value) === undefined)
        problems.push(`${where}: field "analysis_identity" must be an object`);
    } else {
      keys.push(...parseKeys(value, where, field, problems));
    }
  }
  return keys;
}

const EMPTY_DUPES: ParsedDupes = {
  cloneGroups: [],
  cloneFingerprints: [],
  normalizedCloneFingerprints: [],
};

function parseDupes(
  source: CommittedText,
  label: string,
  problems: string[],
): ParsedDupes {
  const shape = 'a JSON object with "kind": "dupes"';
  const obj = parseJsonObject(source, DUPES_FILE, label, shape, problems);
  if (obj === undefined) return EMPTY_DUPES;
  const { where, own } = obj;
  if (own.get("kind") !== "dupes") {
    problems.push(`${where} must be ${shape}`);
    return EMPTY_DUPES;
  }
  for (const field of own.keys())
    if (!DUPES_FIELDS.has(field))
      problems.push(`${where}: unexpected field "${field}"`);
  const list = (field: string, required: boolean) => {
    const raw = own.get(field);
    return !required && raw === undefined
      ? []
      : parseKeys(raw, where, field, problems);
  };
  return {
    cloneGroups: list("clone_groups", true),
    cloneFingerprints: list("clone_fingerprints", false),
    normalizedCloneFingerprints: list("normalized_clone_fingerprints", false),
  };
}

function parseApprovalEntry(
  where: string,
  key: string,
  value: unknown,
  problems: string[],
): RecordedHitApproval | undefined {
  const own = asPlainObject(value);
  if (own === undefined) {
    problems.push(
      `${where}: approval for "${key}" must be an object with ticket, reason, and owner`,
    );
    return undefined;
  }
  let valid = true;
  for (const field of own.keys()) {
    if (!APPROVAL_FIELDS.has(field)) {
      problems.push(
        `${where}: approval for "${key}" has unexpected field "${field}"`,
      );
      valid = false;
    }
  }
  const ticket = own.get("ticket");
  if (
    typeof ticket !== "number" ||
    !Number.isSafeInteger(ticket) ||
    ticket <= 0
  ) {
    problems.push(
      `${where}: approval for "${key}" field "ticket" must be a positive integer`,
    );
    valid = false;
  }
  const reason = own.get("reason");
  if (typeof reason !== "string" || reason.trim() === "") {
    problems.push(
      `${where}: approval for "${key}" field "reason" must be a non-empty string`,
    );
    valid = false;
  }
  const owner = own.get("owner");
  if (typeof owner !== "string" || owner.trim() === "") {
    problems.push(
      `${where}: approval for "${key}" field "owner" must be a non-empty string`,
    );
    valid = false;
  }
  if (
    !valid ||
    typeof ticket !== "number" ||
    typeof reason !== "string" ||
    typeof owner !== "string"
  )
    return undefined;
  return { ticket, reason: reason.trim(), owner: owner.trim() };
}

function parseApprovalSection(
  where: string,
  section: RecordedHitKind,
  value: unknown,
  problems: string[],
): ApprovalMap {
  const map = new Map<RecordedHitKey, RecordedHitApproval>();
  const own = asPlainObject(value);
  if (own === undefined) {
    problems.push(`${where}: field "${section}" must be a JSON object`);
    return map;
  }
  for (const [rawKey, entryValue] of own) {
    if (!isRecordedHitKey(rawKey)) {
      problems.push(`${where}: field "${section}" contains an empty key`);
      continue;
    }
    const entry = parseApprovalEntry(where, rawKey, entryValue, problems);
    if (entry !== undefined) map.set(rawKey, entry);
  }
  return map;
}

function parseApprovals(
  source: CommittedText,
  label: string,
  problems: string[],
): ParsedApprovals | undefined {
  const shape = 'a JSON object with "dead-code" and "dupes" fields';
  const obj = parseJsonObject(source, APPROVALS_FILE, label, shape, problems);
  if (obj === undefined) return undefined;
  const { where, own } = obj;
  for (const field of own.keys())
    if (field !== "dead-code" && field !== "dupes")
      problems.push(`${where}: unexpected top-level field "${field}"`);
  const section = (kind: RecordedHitKind): ApprovalMap =>
    parseApprovalSection(where, kind, own.get(kind), problems);
  return { deadCode: section("dead-code"), dupes: section("dupes") };
}

function mapPipeParts(
  segment: string,
  renames: RenameMap,
  stripRange: boolean,
): string {
  return segment
    .split("|")
    .map((part) => {
      const bare = stripRange ? part.replace(/:\d+-\d+$/, "") : part;
      return renames.get(bare) ?? bare;
    })
    .toSorted(byCodeUnit)
    .join("|");
}

function mapKeyPaths(key: RecordedHitKey, renames: RenameMap): RecordedHitKey {
  if (renames.size === 0) return key;
  const mapped = key
    .split(":")
    .map((s) =>
      s.includes("|") ? mapPipeParts(s, renames, false) : (renames.get(s) ?? s),
    )
    .join(":");
  return isRecordedHitKey(mapped) ? mapped : key;
}

function cloneGroupPathPair(
  group: RecordedHitKey,
  renames: RenameMap,
): RecordedHitKey {
  const pair = mapPipeParts(group, renames, true);
  return isRecordedHitKey(pair) ? pair : group;
}

function countKeys(
  keys: readonly RecordedHitKey[],
  normalize: (key: RecordedHitKey) => RecordedHitKey,
): ReadonlyMap<RecordedHitKey, number> {
  const counts = new Map<RecordedHitKey, number>();
  for (const key of keys) {
    const normalized = normalize(key);
    counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
  }
  return counts;
}

function judgeHeadKey(
  file: RecordedHitKind,
  key: RecordedHitKey,
  admittedByBase: boolean,
  approvals: ApprovalMap | undefined,
): KeyOutcome {
  if (admittedByBase) return { kind: "admitted-by-base" };
  if (approvals === undefined)
    return {
      kind: "refused",
      refusal: { kind: "missing-approvals-file", file, key },
    };
  if (approvals.has(key)) return { kind: "admitted-by-approval" };
  return { kind: "refused", refusal: { kind: "new-key", file, key } };
}

function judgeSet(
  file: RecordedHitKind,
  base: readonly RecordedHitKey[],
  head: readonly RecordedHitKey[],
  approvals: ApprovalMap | undefined,
): readonly KeyOutcome[] {
  const baseSet = new Set(base);
  return [...new Set(head)]
    .toSorted(byCodeUnit)
    .map((key) => judgeHeadKey(file, key, baseSet.has(key), approvals));
}

function collectOutcomes(outcomes: readonly KeyOutcome[]): readonly Refusal[] {
  const refusals: Refusal[] = [];
  for (const outcome of outcomes) {
    switch (outcome.kind) {
      case "admitted-by-base":
      case "admitted-by-approval":
        break;
      case "refused":
      case "orphan-approval":
        refusals.push(outcome.refusal);
        break;
      default: {
        const unhandled: never = outcome;
        return unhandled;
      }
    }
  }
  return refusals;
}

function collectOrphans(
  file: RecordedHitKind,
  approvals: ApprovalMap | undefined,
  headKeys: ReadonlySet<RecordedHitKey>,
): readonly KeyOutcome[] {
  if (approvals === undefined) return [];
  return [...approvals.keys()]
    .toSorted(byCodeUnit)
    .filter((key) => !headKeys.has(key))
    .map((key) => ({
      kind: "orphan-approval",
      refusal: { kind: "orphan-approval", file, key },
    }));
}

function collectRemovedApprovals(
  file: RecordedHitKind,
  baseApprovals: ApprovalMap | undefined,
  headApprovals: ApprovalMap | undefined,
  headKeys: ReadonlySet<RecordedHitKey>,
  renames: RenameMap,
): readonly KeyOutcome[] {
  if (baseApprovals === undefined) return [];
  const mapped = new Set(
    [...baseApprovals.keys()].map((key) => mapKeyPaths(key, renames)),
  );
  return [...mapped]
    .toSorted(byCodeUnit)
    .filter((key) => headKeys.has(key) && !headApprovals?.has(key))
    .map((key) => ({
      kind: "refused",
      refusal: { kind: "approval-removed", file, key },
    }));
}

function compareDeadCode(
  baseKeys: readonly RecordedHitKey[],
  headKeys: readonly RecordedHitKey[],
  renames: RenameMap,
  baseApp: ApprovalMap | undefined,
  headApp: ApprovalMap | undefined,
): readonly KeyOutcome[] {
  const baseCounts = countKeys(baseKeys, (key) => mapKeyPaths(key, renames));
  const headCounts = countKeys(headKeys, (key) => key);
  const headSet = new Set(headCounts.keys());
  return [
    ...[...headSet]
      .toSorted(byCodeUnit)
      .map((key) =>
        judgeHeadKey(
          "dead-code",
          key,
          (headCounts.get(key) ?? 0) <= (baseCounts.get(key) ?? 0),
          headApp,
        ),
      ),
    ...collectOrphans("dead-code", headApp, headSet),
    ...collectRemovedApprovals("dead-code", baseApp, headApp, headSet, renames),
  ];
}

function compareDupes(
  base: ParsedDupes,
  head: ParsedDupes,
  renames: RenameMap,
  baseApp: ApprovalMap | undefined,
  headApp: ApprovalMap | undefined,
): readonly KeyOutcome[] {
  const basePairs = countKeys(base.cloneGroups, (g) =>
    cloneGroupPathPair(g, renames),
  );
  const headPairs = countKeys(head.cloneGroups, (g) =>
    cloneGroupPathPair(g, new Map()),
  );
  const headAll = new Set<RecordedHitKey>([
    ...headPairs.keys(),
    ...head.cloneFingerprints,
    ...head.normalizedCloneFingerprints,
  ]);
  return [
    ...[...headPairs.keys()]
      .toSorted(byCodeUnit)
      .map((pair) =>
        judgeHeadKey(
          "dupes",
          pair,
          (headPairs.get(pair) ?? 0) <= (basePairs.get(pair) ?? 0),
          headApp,
        ),
      ),
    ...judgeSet(
      "dupes",
      base.cloneFingerprints,
      head.cloneFingerprints,
      headApp,
    ),
    ...judgeSet(
      "dupes",
      base.normalizedCloneFingerprints,
      head.normalizedCloneFingerprints,
      headApp,
    ),
    ...collectOrphans("dupes", headApp, headAll),
    ...collectRemovedApprovals("dupes", baseApp, headApp, headAll, renames),
  ];
}

export function compareRecordedHitKeys(options: {
  readonly renames: RenameMap;
  readonly base: RecordedHitTexts;
  readonly head: RecordedHitTexts;
}): RecordedHitKeyResult {
  const { renames, base, head } = options;
  const problems: string[] = [];
  const baseDead = parseDeadCode(base.deadCode, "base", problems);
  const headDead = parseDeadCode(head.deadCode, "head", problems);
  const baseDupes = parseDupes(base.dupes, "base", problems);
  const headDupes = parseDupes(head.dupes, "head", problems);
  const baseApp = parseApprovals(base.approvals, "base", problems);
  const headApp = parseApprovals(head.approvals, "head", problems);

  const [firstProblem, ...restProblems] = problems;
  if (firstProblem !== undefined)
    return { kind: "malformed", problems: [firstProblem, ...restProblems] };

  const refusals = collectOutcomes([
    ...compareDeadCode(
      baseDead,
      headDead,
      renames,
      baseApp?.deadCode,
      headApp?.deadCode,
    ),
    ...compareDupes(
      baseDupes,
      headDupes,
      renames,
      baseApp?.dupes,
      headApp?.dupes,
    ),
  ]);
  const [firstRefusal, ...restRefusals] = refusals;
  if (firstRefusal !== undefined)
    return { kind: "refused", refusals: [firstRefusal, ...restRefusals] };
  return { kind: "admitted" };
}
