import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compareText, isPlainRecord, ownField } from "./settings-definition.ts";

export const HOSTED_CHECK_WORKFLOW_FILE = ".github/workflows/ci.yml";

function workflowError(detail: string, repair: string): Error {
  return new Error(
    `${HOSTED_CHECK_WORKFLOW_FILE}: ${detail}. Repair: ${repair} in ${HOSTED_CHECK_WORKFLOW_FILE} before running repo-settings.`,
  );
}

function matrixEntryObjects(
  value: unknown,
  jobId: string,
  field: "include" | "exclude",
): readonly Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw workflowError(
      `job ${JSON.stringify(jobId)} strategy.matrix.${field} must be a YAML list`,
      `replace dynamic or malformed strategy.matrix.${field}`,
    );
  const entries: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isPlainRecord(item))
      throw workflowError(
        `job ${JSON.stringify(jobId)} strategy.matrix.${field} entries must be YAML mappings`,
        `fix strategy.matrix.${field}`,
      );
    entries.push(Object.fromEntries(Object.entries(item)));
  }
  return entries;
}

function matrixValueText(value: unknown): string {
  return typeof value === "object" && value !== null
    ? JSON.stringify(value)
    : String(value);
}

function matrixBaseCombinations(
  axes: readonly (readonly [string, readonly unknown[]])[],
): Record<string, unknown>[] {
  let combos: Record<string, unknown>[] = [{}];
  for (const [axis, values] of axes) {
    const next: Record<string, unknown>[] = [];
    for (const prefix of combos) {
      for (const value of values) next.push({ ...prefix, [axis]: value });
    }
    combos = next;
  }
  return combos;
}

function matrixAxes(
  matrix: Record<string, unknown>,
  jobId: string,
): readonly (readonly [string, readonly unknown[]])[] {
  const axes: [string, readonly unknown[]][] = [];
  for (const [axis, values] of Object.entries(matrix)) {
    if (axis === "include" || axis === "exclude") continue;
    if (!Array.isArray(values) || values.length === 0)
      throw workflowError(
        `job ${JSON.stringify(jobId)} strategy.matrix.${axis} must be a non-empty list`,
        `replace dynamic or empty strategy.matrix.${axis}`,
      );
    axes.push([axis, Array.from<unknown>(values)]);
  }
  return axes;
}

function matchesAllEntries(
  combo: Record<string, unknown>,
  matcher: Record<string, unknown>,
): boolean {
  const entries = Object.entries(matcher);
  if (entries.length === 0) return false;
  return entries.every(
    ([key, value]) =>
      Object.hasOwn(combo, key) &&
      matrixValueText(combo[key]) === matrixValueText(value),
  );
}

type MatrixRow = {
  readonly values: Record<string, unknown>;
  readonly original: boolean;
};

function matchesOriginalAxes(
  combo: Record<string, unknown>,
  addition: Record<string, unknown>,
  axisNames: readonly string[],
): boolean {
  const axisKeys = axisNames.filter((axis) => Object.hasOwn(addition, axis));
  return axisKeys.every(
    (axis) =>
      Object.hasOwn(combo, axis) &&
      matrixValueText(combo[axis]) === matrixValueText(addition[axis]),
  );
}

function applyMatrixIncludes(
  combos: Record<string, unknown>[],
  includes: readonly Record<string, unknown>[],
  axisNames: readonly string[],
): readonly MatrixRow[] {
  const originalRows: MatrixRow[] = combos.map((combo) => ({
    values: { ...combo },
    original: true,
  }));
  const addedRows: MatrixRow[] = [];
  for (const addition of includes) {
    const matching = originalRows.filter((row) =>
      matchesOriginalAxes(row.values, addition, axisNames),
    );
    if (matching.length === 0) {
      addedRows.push({ values: { ...addition }, original: false });
      continue;
    }
    for (const row of matching) {
      for (const [key, value] of Object.entries(addition)) {
        row.values[key] = value;
      }
    }
  }
  return [...originalRows, ...addedRows];
}

function formatMatrixJobName(
  baseName: string,
  row: MatrixRow,
  axisNames: readonly string[],
): string {
  const combo = row.values;
  if (baseName.includes("${{")) {
    return baseName.replace(
      /\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g,
      (_match, key: string) =>
        Object.hasOwn(combo, key) ? matrixValueText(combo[key]) : "",
    );
  }
  const baseValues = axisNames
    .filter((axis) => Object.hasOwn(combo, axis))
    .map((axis) => matrixValueText(combo[axis]));
  const extraValues = row.original
    ? []
    : Object.entries(combo)
        .filter(([key]) => !axisNames.includes(key))
        .map(([, value]) => matrixValueText(value));
  const values =
    baseValues.length + extraValues.length > 0
      ? [...baseValues, ...extraValues]
      : Object.values(combo).map(matrixValueText);
  return values.length === 0 ? baseName : `${baseName} (${values.join(", ")})`;
}

function requireStaticJobName(jobId: string, contextName: string): string {
  if (!contextName.includes("${{")) return contextName;
  throw workflowError(
    `job ${JSON.stringify(jobId)} name ${JSON.stringify(contextName)} contains an unresolved GitHub Actions expression`,
    `use a static job name or direct \${{ matrix.<key> }} references for job ${JSON.stringify(jobId)}`,
  );
}

function jobBaseName(jobId: string, job: unknown): string {
  const customName = ownField(job, "name");
  return typeof customName === "string" && customName.trim() !== ""
    ? customName.trim()
    : jobId;
}

function readJobMatrix(
  jobId: string,
  job: unknown,
): Record<string, unknown> | undefined {
  const strategy = ownField(job, "strategy");
  if (strategy === undefined) return undefined;
  if (!isPlainRecord(strategy))
    throw workflowError(
      `job ${JSON.stringify(jobId)} strategy must be a YAML mapping`,
      "fix strategy",
    );
  const matrix = ownField(strategy, "matrix");
  if (matrix === undefined) return undefined;
  if (!isPlainRecord(matrix))
    throw workflowError(
      `job ${JSON.stringify(jobId)} strategy.matrix cannot be resolved statically`,
      "define a static strategy.matrix mapping",
    );
  return Object.fromEntries(Object.entries(matrix));
}

function expandMatrixContexts(
  jobId: string,
  baseName: string,
  matrixRecord: Record<string, unknown>,
): readonly string[] {
  const axes = matrixAxes(matrixRecord, jobId);
  const excludes = matrixEntryObjects(
    matrixRecord["exclude"],
    jobId,
    "exclude",
  );
  const includes = matrixEntryObjects(
    matrixRecord["include"],
    jobId,
    "include",
  );
  if (axes.length === 0 && includes.length === 0)
    throw workflowError(
      `job ${JSON.stringify(jobId)} strategy.matrix defines no axes or include entries`,
      "add matrix axes or include entries",
    );
  const baseCombos = axes.length > 0 ? matrixBaseCombinations(axes) : [];
  const filtered = baseCombos.filter(
    (combo) => !excludes.some((rule) => matchesAllEntries(combo, rule)),
  );
  const axisNames = axes.map(([axis]) => axis);
  const finalRows = applyMatrixIncludes(filtered, includes, axisNames);
  return finalRows.map((row) =>
    requireStaticJobName(jobId, formatMatrixJobName(baseName, row, axisNames)),
  );
}

function expandJobContexts(jobId: string, job: unknown): readonly string[] {
  const baseName = jobBaseName(jobId, job);
  const matrixRecord = readJobMatrix(jobId, job);
  if (matrixRecord === undefined)
    return [requireStaticJobName(jobId, baseName)];
  return expandMatrixContexts(jobId, baseName, matrixRecord);
}

function workflowChecks(workflowText: string): readonly string[] {
  const parsed: unknown = Bun.YAML.parse(workflowText);
  const jobs = ownField(parsed, "jobs");
  if (!isPlainRecord(jobs))
    throw workflowError("has no jobs map", "define jobs");
  const contexts: string[] = [];
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!isPlainRecord(job))
      throw workflowError(
        `job ${JSON.stringify(jobId)} must be a YAML mapping`,
        `fix or remove job ${JSON.stringify(jobId)}`,
      );
    contexts.push(...expandJobContexts(jobId, job));
  }
  if (contexts.length === 0)
    throw workflowError(
      "gives no required check, since its jobs and matrix rows expand to no job, and repo-settings would leave the branch with no required check",
      "add a job, or keep at least one strategy.matrix row,",
    );
  return [...new Set(contexts)].sort(compareText);
}

export function readWorkflowChecks(root: string): readonly string[] {
  const file = join(root, HOSTED_CHECK_WORKFLOW_FILE);
  if (!existsSync(file))
    throw new Error(
      `${HOSTED_CHECK_WORKFLOW_FILE} is missing from ${root}. Repair: restore ${HOSTED_CHECK_WORKFLOW_FILE} before running repo-settings.`,
    );
  return workflowChecks(readFileSync(file, "utf8"));
}
