import type {
  RepositoryTarget,
  SeamResult,
  SettingsSeam,
} from "./github-seam.ts";
import { checkLiveRuleset, rulesetRecord } from "./ruleset-record.ts";
import {
  isPlainRecord,
  ownField,
  readText,
  type SettingsDefinition,
  unknownList,
} from "./settings-definition.ts";
import {
  commandSeamRefusal,
  refusal,
  repoBase,
  repoLabel,
  requestFailedRefusal,
  type SettingsRefusal,
  unreadableFieldsRefusal,
} from "./settings-refusal.ts";

export type RuleSuiteReport = {
  readonly id: number;
  readonly ref: string;
  readonly actor: string;
  readonly result: string;
  readonly evaluations: readonly {
    readonly ruleType: string;
    readonly rulesetName: string;
    readonly result: string;
    readonly enforcement: string;
  }[];
};

export type RuleSuiteOutcome =
  | {
      readonly ok: true;
      readonly slug: RepositoryTarget;
      readonly suites: readonly RuleSuiteReport[];
    }
  | SettingsRefusal;

export type RulesetSummary = { readonly id: number; readonly name: string };

export type RulesetReadOutcome =
  | {
      readonly ok: true;
      readonly matchedRulesetId: number | undefined;
      readonly liveRuleset: Record<string, unknown> | undefined;
      readonly candidateRulesets: readonly RulesetSummary[];
    }
  | SettingsRefusal;

const rulesetsPerPage = 100;
const maxRulesetPages = 50;

const isPlanLimitError = (
  response: SeamResult,
  isPrivate: boolean,
): boolean => {
  const text = (response.message ?? "").toLowerCase();
  return (
    /upgrade to github pro|make this repository public|plan/.test(text) ||
    (isPrivate && response.status === 403 && text.includes("ruleset"))
  );
};

function sameTargetAndConditions(
  candidate: Record<string, unknown>,
  definition: SettingsDefinition,
): boolean {
  const norm = rulesetRecord(candidate);
  const inc = ownField(ownField(norm["conditions"], "ref_name"), "include");
  return (
    norm["target"] === definition.ruleset.target &&
    Array.isArray(inc) &&
    definition.ruleset.conditions.ref_name.include.every((x) => inc.includes(x))
  );
}

async function readSingleRulesetDetail(
  seam: SettingsSeam,
  slug: RepositoryTarget,
  id: number,
): Promise<RulesetReadOutcome> {
  const base = repoBase(slug);
  const detail = await seam.request(
    "GET",
    `${base}/rulesets/${String(id)}?includes_parents=false`,
  );
  if (detail.status !== 200 || !isPlainRecord(detail.body))
    return requestFailedRefusal(
      `GET ${base}/rulesets/${String(id)}`,
      detail,
      `check ruleset read permissions on ${repoLabel(slug)} and rerun bun run repo-settings.`,
    );
  const unreadable = checkLiveRuleset(detail.body);
  if (unreadable.length > 0) return unreadableFieldsRefusal(slug, unreadable);
  return {
    ok: true,
    matchedRulesetId: id,
    liveRuleset: { ...detail.body },
    candidateRulesets: [],
  };
}

function rulesetsListError(
  slug: RepositoryTarget,
  response: SeamResult,
  isPrivate: boolean,
): SettingsRefusal {
  const repo = repoLabel(slug);
  if (isPlanLimitError(response, isPrivate))
    return refusal(
      "plan-limit",
      `Rulesets are unavailable on private repository ${repo}: GitHub Free private repositories do not support repository rulesets (${response.message ?? "plan limit"}).`,
      "upgrade to GitHub Pro, Team or Enterprise, or make the repository public before running repo-settings.",
    );
  return requestFailedRefusal(
    `GET ${repoBase(slug)}/rulesets`,
    response,
    `check repository permissions on ${repo} and rerun bun run repo-settings.`,
  );
}

async function findCandidateRulesets(
  seam: SettingsSeam,
  slug: RepositoryTarget,
  base: string,
  repoRulesets: readonly unknown[],
  definition: SettingsDefinition,
): Promise<
  | { readonly ok: true; readonly candidates: readonly RulesetSummary[] }
  | SettingsRefusal
> {
  const candidates: { id: number; name: string }[] = [];
  for (const summary of repoRulesets) {
    const id = Number(ownField(summary, "id"));
    const name = readText(ownField(summary, "name"));
    const detail = await seam.request(
      "GET",
      `${base}/rulesets/${String(id)}?includes_parents=false`,
    );
    if (detail.status !== 200)
      return requestFailedRefusal(
        `GET ${base}/rulesets/${String(id)}`,
        detail,
        `check ruleset read permissions on ${repoLabel(slug)} and rerun bun run repo-settings.`,
      );
    if (!isPlainRecord(detail.body))
      return unreadableFieldsRefusal(slug, [`rulesets.${String(id)}`]);
    if (sameTargetAndConditions({ ...detail.body }, definition))
      candidates.push({ id, name });
  }
  return { ok: true, candidates };
}

const isValidRulesetSummary = (entry: unknown): boolean =>
  isPlainRecord(entry) &&
  typeof ownField(entry, "id") === "number" &&
  Number.isSafeInteger(ownField(entry, "id")) &&
  typeof ownField(entry, "name") === "string" &&
  (ownField(entry, "source_type") === undefined ||
    typeof ownField(entry, "source_type") === "string");

async function readAllRulesetSummaries(
  seam: SettingsSeam,
  slug: RepositoryTarget,
  isPrivate: boolean,
): Promise<
  | { readonly ok: true; readonly summaries: readonly unknown[] }
  | SettingsRefusal
> {
  const base = repoBase(slug);
  const allSummaries: unknown[] = [];
  for (let page = 1; page <= maxRulesetPages; page += 1) {
    const response = await seam.request(
      "GET",
      `${base}/rulesets?includes_parents=false&per_page=${String(rulesetsPerPage)}&page=${String(page)}`,
    );
    if (response.status !== 200)
      return rulesetsListError(slug, response, isPrivate);
    if (!Array.isArray(response.body))
      return unreadableFieldsRefusal(slug, ["rulesets"]);
    const entries = Array.from<unknown>(response.body);
    if (entries.some((entry) => !isValidRulesetSummary(entry)))
      return unreadableFieldsRefusal(slug, ["rulesets"]);
    allSummaries.push(...entries);
    if (entries.length < rulesetsPerPage)
      return { ok: true, summaries: allSummaries };
  }
  return unreadableFieldsRefusal(slug, ["rulesets"]);
}

export async function readRulesetByName(
  seam: SettingsSeam,
  slug: RepositoryTarget,
  definition: SettingsDefinition,
  isPrivate: boolean,
): Promise<RulesetReadOutcome> {
  const base = repoBase(slug);
  const listed = await readAllRulesetSummaries(seam, slug, isPrivate);
  if (!listed.ok) return listed;

  const repoRulesets = listed.summaries.filter((entry) => {
    const sourceType = ownField(entry, "source_type");
    return sourceType === undefined || sourceType === "Repository";
  });
  const matched = repoRulesets.filter(
    (entry) => ownField(entry, "name") === definition.ruleset.name,
  );
  if (matched.length > 1) {
    const repo = repoLabel(slug);
    const ids = matched.map((e) => String(ownField(e, "id"))).join(", ");
    return refusal(
      "duplicate-ruleset",
      `Found ${String(matched.length)} rulesets named ${JSON.stringify(definition.ruleset.name)} on ${repo} (ids: ${ids}).`,
      `remove or rename the duplicate rulesets (${ids}) on ${repo}, then rerun bun run repo-settings.`,
    );
  }
  if (matched.length === 1)
    return await readSingleRulesetDetail(
      seam,
      slug,
      Number(ownField(matched[0], "id")),
    );
  const candidates = await findCandidateRulesets(
    seam,
    slug,
    base,
    repoRulesets,
    definition,
  );
  return candidates.ok
    ? {
        ok: true,
        matchedRulesetId: undefined,
        liveRuleset: undefined,
        candidateRulesets: candidates.candidates,
      }
    : candidates;
}

type FailedRuleSuiteSummary = {
  readonly id: number;
  readonly ref: string;
  readonly actorName: string;
};

function parseFailedRuleSuites(
  raw: unknown,
):
  | { readonly ok: true; readonly suites: readonly FailedRuleSuiteSummary[] }
  | { readonly ok: false; readonly field: "rule_suites" | "rule_suites.id" } {
  if (!Array.isArray(raw)) return { ok: false, field: "rule_suites" };
  const suites: FailedRuleSuiteSummary[] = [];
  for (const entry of Array.from<unknown>(raw)) {
    if (!isPlainRecord(entry)) return { ok: false, field: "rule_suites" };
    if (ownField(entry, "result") !== "fail") continue;
    const rawId = ownField(entry, "id");
    if (
      typeof rawId !== "number" ||
      !Number.isSafeInteger(rawId) ||
      rawId <= 0
    ) {
      return { ok: false, field: "rule_suites.id" };
    }
    suites.push({
      id: rawId,
      ref: readText(ownField(entry, "ref")),
      actorName: readText(ownField(entry, "actor_name")),
    });
  }
  return { ok: true, suites };
}

export async function readRuleSuites(
  seam: SettingsSeam,
  slug: RepositoryTarget,
): Promise<RuleSuiteOutcome> {
  const base = repoBase(slug);
  const listResponse = await seam.request(
    "GET",
    `${base}/rulesets/rule-suites?rule_suite_result=fail`,
  );
  const repo = repoLabel(slug);
  const forbidden = (label: string, res: SeamResult) =>
    refusal(
      "rule-suites-forbidden",
      `Cannot read ${label} on ${repo} (HTTP 403): ${res.message ?? "forbidden"}.`,
      `ask a repository admin on ${repo} to inspect rule suites or grant read access.`,
    );
  const explainRepair = `check repository access on ${repo} and rerun bun run repo-settings --explain.`;
  if (listResponse.status === 403)
    return forbidden("rule suites", listResponse);
  if (listResponse.status !== 200)
    return (
      commandSeamRefusal(slug, listResponse) ??
      requestFailedRefusal(
        `GET ${base}/rulesets/rule-suites`,
        listResponse,
        explainRepair,
      )
    );

  const parsedSuites = parseFailedRuleSuites(listResponse.body);
  if (!parsedSuites.ok)
    return unreadableFieldsRefusal(slug, [parsedSuites.field]);
  const explanations: RuleSuiteReport[] = [];

  for (const suite of parsedSuites.suites) {
    const { id } = suite;
    const detailResponse = await seam.request(
      "GET",
      `${base}/rulesets/rule-suites/${String(id)}`,
    );
    if (detailResponse.status === 403)
      return forbidden(`rule suite ${String(id)}`, detailResponse);
    if (detailResponse.status !== 200)
      return requestFailedRefusal(
        `GET ${base}/rulesets/rule-suites/${String(id)}`,
        detailResponse,
        explainRepair,
      );
    const rawEvaluations = ownField(detailResponse.body, "rule_evaluations");
    if (!Array.isArray(rawEvaluations))
      return unreadableFieldsRefusal(slug, [
        `rule_suites.${String(id)}.rule_evaluations`,
      ]);
    const detail = detailResponse.body;
    const textField = (obj: unknown, key: string, fallback = "") =>
      readText(ownField(obj, key), fallback);
    const evaluations = unknownList(rawEvaluations)
      .filter((item) => ownField(item, "result") === "fail")
      .map((item) => ({
        ruleType: textField(item, "rule_type", "unknown"),
        rulesetName: textField(
          ownField(item, "rule_source"),
          "name",
          "unknown",
        ),
        result: textField(item, "result", "fail"),
        enforcement: textField(item, "enforcement", "active"),
      }));
    explanations.push({
      id,
      ref: textField(detail, "ref", suite.ref),
      actor: textField(detail, "actor_name", suite.actorName),
      result: textField(detail, "result", "fail"),
      evaluations,
    });
  }

  return { ok: true, slug, suites: explanations };
}
