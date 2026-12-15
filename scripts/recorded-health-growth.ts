import {
  asPlainObject,
  listEntriesInOrder,
  parseJsonValue,
} from "./recorded-hits-json.ts";

export type HealthCountEntry = {
  readonly count: number;
  readonly approved: string | undefined;
};

export type HealthCountTable = ReadonlyMap<
  string,
  ReadonlyMap<string, HealthCountEntry>
>;

export type RecordedHealthHits = {
  readonly findingCounts: HealthCountTable;
  readonly identities: HealthCountTable;
};

export type RecordedHealthOutputs = {
  readonly baseSha: string;
  readonly headSha: string;
  readonly baseOutput: string;
  readonly headOutput: string;
  readonly identities: readonly string[];
};

export type RecordedHealthGrowthOptions = {
  readonly baseRevision: string;
  readonly headRevision: string;
  readonly baseHealth: RecordedHealthHits | undefined;
  readonly headHealth: RecordedHealthHits | undefined;
  readonly outputs: RecordedHealthOutputs | undefined;
  readonly renames: ReadonlyMap<string, string>;
};

export type RecordedHealthGrowthResult =
  | { readonly kind: "admitted" }
  | {
      readonly kind: "refused";
      readonly refusals: readonly [string, ...string[]];
    }
  | { readonly kind: "malformed"; readonly message: string };

type FindingMetric = {
  readonly lineCount: number;
  readonly cyclomatic: number;
  readonly cognitive: number;
};

type ParseResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "malformed"; readonly message: string };

type HealthMetricsData = {
  readonly baseRevision: string;
  readonly headRevision: string;
  readonly baseHealth: HealthCountTable;
  readonly headHealth: HealthCountTable | undefined;
  readonly baseMetrics: ReadonlyMap<string, readonly FindingMetric[]>;
  readonly headMetrics: ReadonlyMap<string, readonly FindingMetric[]>;
  readonly renames: ReadonlyMap<string, string>;
};

const HEALTH_FILE = "recorded-hits/fallow-health.json";

function splitIdentity(identity: string): readonly [string, string] {
  const separator = identity.indexOf("\0");
  return separator === -1
    ? [identity, ""]
    : [identity.slice(0, separator), identity.slice(separator + 1)];
}

function badFallowField(revision: string, key: string): ParseResult<never> {
  return {
    kind: "malformed",
    message: `fallow health JSON at ${revision} has invalid finding field "${key}". Repair: install the pinned fallow with bun install --frozen-lockfile, then run this check again.`,
  };
}

function requireHealthObject(
  value: unknown,
  where: string,
  shape: string,
): ParseResult<ReadonlyMap<string, unknown>> {
  const own = asPlainObject(value);
  if (own === undefined) {
    return {
      kind: "malformed",
      message: `${where} is not ${shape}, so the recorded health sizes check cannot read it. Repair: restore that shape, then run this check again.`,
    };
  }
  return { kind: "ok", value: own };
}

function readMetricNumber(
  record: ReadonlyMap<string, unknown>,
  key: string,
  revision: string,
): ParseResult<number> {
  const value = record.get(key);
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return { kind: "ok", value };
  }
  return badFallowField(revision, key);
}

function readMetricString(
  record: ReadonlyMap<string, unknown>,
  key: string,
  revision: string,
): ParseResult<string> {
  const value = record.get(key);
  if (typeof value === "string" && value !== "") {
    return { kind: "ok", value };
  }
  return badFallowField(revision, key);
}

function readMetricRecord(
  record: ReadonlyMap<string, unknown>,
  revision: string,
): ParseResult<FindingMetric> {
  const lineCount = readMetricNumber(record, "line_count", revision);
  if (lineCount.kind === "malformed") return lineCount;
  const cyclomatic = readMetricNumber(record, "cyclomatic", revision);
  if (cyclomatic.kind === "malformed") return cyclomatic;
  const cognitive = readMetricNumber(record, "cognitive", revision);
  if (cognitive.kind === "malformed") return cognitive;
  return {
    kind: "ok",
    value: {
      lineCount: lineCount.value,
      cyclomatic: cyclomatic.value,
      cognitive: cognitive.value,
    },
  };
}

function parseFallowFindings(
  stdout: string,
  revision: string,
): ParseResult<ReadonlyMap<string, readonly FindingMetric[]>> {
  const where = `fallow health output at ${revision}`;
  const parsed = parseJsonValue(stdout);
  if (parsed.kind === "invalid") {
    return {
      kind: "malformed",
      message: `${where} is not valid JSON: ${parsed.detail}. Repair: restore valid JSON, then run this check again.`,
    };
  }
  const root = requireHealthObject(
    parsed.value,
    where,
    '{ "findings": [...] }',
  );
  if (root.kind === "malformed") return root;
  const findings = root.value.get("findings");
  const overrides = root.value.get("threshold_overrides");
  if (!Array.isArray(findings)) return badFallowField(revision, "findings");
  if (overrides !== undefined && !Array.isArray(overrides)) {
    return badFallowField(revision, "threshold_overrides");
  }
  const byIdentity = new Map<string, FindingMetric[]>();
  const push = (key: string, metric: FindingMetric): void => {
    const list = byIdentity.get(key) ?? [];
    list.push(metric);
    byIdentity.set(key, list);
  };
  for (const item of findings) {
    const own = requireHealthObject(item, where, "a finding");
    if (own.kind === "malformed") return own;
    const path = readMetricString(own.value, "path", revision);
    if (path.kind === "malformed") return path;
    const name = readMetricString(own.value, "name", revision);
    if (name.kind === "malformed") return name;
    const metric = readMetricRecord(own.value, revision);
    if (metric.kind === "malformed") return metric;
    push(`${path.value}\0${name.value}`, metric.value);
  }
  for (const item of overrides ?? []) {
    const own = requireHealthObject(item, where, "a threshold override");
    if (own.kind === "malformed") return own;
    if (own.value.get("status") !== "active") continue;
    const path = readMetricString(own.value, "path", revision);
    if (path.kind === "malformed") return path;
    const fnName = readMetricString(own.value, "function", revision);
    if (fnName.kind === "malformed") return fnName;
    const metricsMap = requireHealthObject(
      own.value.get("metrics"),
      where,
      "override metrics",
    );
    if (metricsMap.kind === "malformed") return metricsMap;
    const metric = readMetricRecord(metricsMap.value, revision);
    if (metric.kind === "malformed") return metric;
    push(`${path.value}\0${fnName.value}`, metric.value);
  }
  return { kind: "ok", value: byIdentity };
}

function hasNewHealthApproval(
  baseKinds: ReadonlyMap<string, HealthCountEntry> | undefined,
  headKinds: ReadonlyMap<string, HealthCountEntry> | undefined,
): boolean {
  if (headKinds === undefined) return false;
  const held = new Set<string>();
  for (const entry of baseKinds?.values() ?? []) {
    if (entry.approved !== undefined) held.add(entry.approved);
  }
  for (const entry of headKinds.values()) {
    if (entry.approved !== undefined && !held.has(entry.approved)) return true;
  }
  return false;
}

function grownMetricsFor(
  name: string,
  baseList: readonly FindingMetric[],
  headList: readonly FindingMetric[],
): readonly string[] {
  const checks: readonly (readonly [
    string,
    (metric: FindingMetric) => number,
  ])[] =
    name === "<file>"
      ? [["file lines", (metric) => metric.lineCount]]
      : [
          ["function lines", (metric) => metric.lineCount],
          ["cyclomatic complexity", (metric) => metric.cyclomatic],
          ["cognitive complexity", (metric) => metric.cognitive],
        ];
  return checks.flatMap(([label, read]) => {
    const baseValues = baseList
      .map(read)
      .toSorted((left, right) => right - left);
    const headValues = headList
      .map(read)
      .toSorted((left, right) => right - left);
    for (let index = 0; index < headValues.length; index += 1) {
      const after = headValues[index];
      const before = baseValues[index] ?? 0;
      if (after !== undefined && after > before) {
        return [`${label} ${before} to ${after}`];
      }
    }
    return [];
  });
}

function findReplacedFunctionGrowth(
  identity: string,
  name: string,
  baseList: readonly FindingMetric[],
  data: HealthMetricsData,
):
  | { readonly otherPath: string; readonly grown: readonly string[] }
  | undefined {
  if (name === "<file>" || name === "") return undefined;
  for (const [otherIdentity, otherHead] of listEntriesInOrder(
    data.headMetrics,
  )) {
    if (!otherIdentity.endsWith(`\0${name}`)) continue;
    if (
      otherHead.length <= (data.baseMetrics.get(otherIdentity)?.length ?? 0)
    ) {
      continue;
    }
    const grown = grownMetricsFor(name, baseList, otherHead);
    if (
      grown.length === 0 ||
      [otherIdentity, identity].some((candidate) =>
        hasNewHealthApproval(
          data.baseHealth.get(identity),
          data.headHealth?.get(candidate),
        ),
      )
    ) {
      continue;
    }
    return { otherPath: splitIdentity(otherIdentity)[0], grown };
  }
  return undefined;
}

function healthRefusalFor(
  identity: string,
  data: HealthMetricsData,
): string | undefined {
  const [path, name] = splitIdentity(identity);
  const headPath = data.renames.get(path) ?? path;
  const headIdentity = `${headPath}\0${name}`;
  const baseList = data.baseMetrics.get(identity) ?? [];
  const headList = data.headMetrics.get(headIdentity);
  if (headList === undefined || headList.length === 0) {
    const replaced = findReplacedFunctionGrowth(identity, name, baseList, data);
    if (replaced === undefined) return undefined;
    return `${HEALTH_FILE}: ${path} function ${name} was replaced by a larger function ${name} in ${replaced.otherPath} from ${data.baseRevision} to ${data.headRevision}: ${replaced.grown.join(", ")}. Repair: shrink ${name} in ${replaced.otherPath}, or make a reviewed change that gives its entry in ${HEALTH_FILE} a new "approved" field naming the ticket or pull request and its reason, then run this check again.`;
  }
  const grown = grownMetricsFor(name, baseList, headList);
  const candidates =
    headIdentity === identity ? [identity] : [headIdentity, identity];
  if (
    grown.length === 0 ||
    candidates.some((candidate) =>
      hasNewHealthApproval(
        data.baseHealth.get(identity),
        data.headHealth?.get(candidate),
      ),
    )
  ) {
    return undefined;
  }
  const finding = name === "<file>" ? "(<file>)" : `function ${name}`;
  const renamedNote = headPath === path ? "" : ` (renamed to ${headPath})`;
  const target = name === "<file>" ? headPath : `${name} in ${headPath}`;
  return `${HEALTH_FILE}: ${path} ${finding}${renamedNote} grew from ${data.baseRevision} to ${data.headRevision}: ${grown.join(", ")}. Repair: shrink ${target}, or make a reviewed change that gives its entry in ${HEALTH_FILE} a new "approved" field naming the ticket or pull request and its reason, then run this check again.`;
}

function checkHealthTable(
  section: string,
  baseTable: HealthCountTable | undefined,
  headTable: HealthCountTable,
  mapKey: (key: string) => string,
  baseRevision: string,
): readonly string[] {
  const mapped = new Map(
    [...(baseTable ?? [])].map(([key, kinds]) => [mapKey(key), kinds]),
  );
  return listEntriesInOrder(headTable).flatMap(([key, kinds]) =>
    listEntriesInOrder(kinds).flatMap(([kind, headEntry]) => {
      const baseEntry =
        mapped.get(key)?.get(kind) ?? baseTable?.get(key)?.get(kind);
      if (baseEntry !== undefined || headEntry.approved !== undefined) {
        return [];
      }
      return [
        `${HEALTH_FILE}: ${section} ${key.replace("\0", " ")} ${kind} is new since ${baseRevision}. Repair: fix the finding, re-key it by path substitution if the file moved, or give its entry in ${HEALTH_FILE} a new "approved" field naming the ticket or pull request and its reason, then run this check again.`,
      ];
    }),
  );
}

export function compareRecordedHealthGrowth(
  options: RecordedHealthGrowthOptions,
): RecordedHealthGrowthResult {
  const mapPath = (path: string): string => options.renames.get(path) ?? path;
  const refusals: string[] =
    options.headHealth === undefined
      ? []
      : [
          ...checkHealthTable(
            "finding_counts",
            options.baseHealth?.findingCounts,
            options.headHealth.findingCounts,
            mapPath,
            options.baseRevision,
          ),
          ...checkHealthTable(
            "identity_finding_counts",
            options.baseHealth?.identities,
            options.headHealth.identities,
            (identity) => {
              const [path, name] = splitIdentity(identity);
              return `${mapPath(path)}\0${name}`;
            },
            options.baseRevision,
          ),
        ];

  if (options.baseHealth !== undefined && options.outputs !== undefined) {
    const parsedBase = parseFallowFindings(
      options.outputs.baseOutput,
      options.outputs.baseSha,
    );
    if (parsedBase.kind === "malformed") return parsedBase;
    const parsedHead = parseFallowFindings(
      options.outputs.headOutput,
      options.outputs.headSha,
    );
    if (parsedHead.kind === "malformed") return parsedHead;
    const data: HealthMetricsData = {
      baseRevision: options.baseRevision,
      headRevision: options.headRevision,
      baseHealth: options.baseHealth.identities,
      headHealth: options.headHealth?.identities,
      baseMetrics: parsedBase.value,
      headMetrics: parsedHead.value,
      renames: options.renames,
    };
    for (const identity of options.outputs.identities) {
      const refusal = healthRefusalFor(identity, data);
      if (refusal !== undefined) refusals.push(refusal);
    }
  }

  const [firstRefusal, ...restRefusals] = refusals;
  if (firstRefusal !== undefined) {
    return { kind: "refused", refusals: [firstRefusal, ...restRefusals] };
  }
  return { kind: "admitted" };
}
