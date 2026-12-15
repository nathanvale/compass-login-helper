import { rulesetRecord } from "./ruleset-record.ts";
import {
  compareText,
  ownField,
  readText,
  unknownList,
  type ActionsFields,
  type RepositoryFields,
  type RulesetRecord,
  type AdvisoryFields,
  type FeatureState,
  type SettingsDefinition,
  targetRulesetRecord,
} from "./settings-definition.ts";

export type SettingsDrift = {
  readonly area: "repository" | "security" | "actions" | "ruleset";
  readonly field: string;
  readonly current: unknown;
  readonly wanted: unknown;
};

export type LiveRepositoryState = {
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly admin: boolean;
  readonly repository: RepositoryFields;
  readonly security: AdvisoryFields;
  readonly actions: ActionsFields;
  readonly matchedRulesetId: number | undefined;
  readonly liveRuleset: Record<string, unknown> | undefined;
  readonly candidateRulesets: readonly {
    readonly id: number;
    readonly name: string;
  }[];
  readonly recentChecks: readonly string[];
};

export type SettingsPlan = {
  readonly differences: readonly SettingsDrift[];
  readonly warnings: readonly string[];
  readonly rulesetAction: "none" | "create" | "update";
  readonly matchedRulesetId: number | undefined;
  readonly wantedRuleset: RulesetRecord;
  readonly manualChecklist: readonly string[];
  readonly admin: boolean;
};

const repositoryBooleanKeys = [
  "allow_merge_commit",
  "allow_squash_merge",
  "allow_rebase_merge",
  "allow_auto_merge",
  "delete_branch_on_merge",
  "allow_update_branch",
  "has_wiki",
  "has_projects",
] as const;

const repositoryStringKeys = [
  "squash_merge_commit_title",
  "squash_merge_commit_message",
] as const;

function readVisibleBoolean(
  repo: unknown,
  field: string,
):
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false; readonly field: string } {
  const value = ownField(repo, field);
  if (typeof value !== "boolean") return { ok: false, field };
  return { ok: true, value };
}

function readVisibleString(
  repo: unknown,
  field: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly field: string } {
  const value = ownField(repo, field);
  if (typeof value !== "string" || value.trim() === "")
    return { ok: false, field };
  return { ok: true, value };
}

function readVisibleFeatureState(
  repo: unknown,
  field: "secret_scanning" | "secret_scanning_push_protection",
):
  | { readonly ok: true; readonly value: FeatureState }
  | { readonly ok: false; readonly field: string } {
  const analysis = ownField(repo, "security_and_analysis");
  const entry = ownField(analysis, field);
  const status = ownField(entry, "status");
  if (status !== "enabled" && status !== "disabled")
    return { ok: false, field: `security_and_analysis.${field}.status` };
  return { ok: true, value: status };
}

function buildRepositoryFields(
  booleans: ReadonlyMap<string, boolean>,
  strings: ReadonlyMap<string, string>,
  features: ReadonlyMap<string, FeatureState>,
): RepositoryFields {
  const flag = (key: string) => booleans.get(key) === true;
  const text = (key: string) => strings.get(key) ?? "";
  const feature = (key: string): FeatureState =>
    features.get(key) === "enabled" ? "enabled" : "disabled";
  return {
    allow_merge_commit: flag("allow_merge_commit"),
    allow_squash_merge: flag("allow_squash_merge"),
    allow_rebase_merge: flag("allow_rebase_merge"),
    allow_auto_merge: flag("allow_auto_merge"),
    delete_branch_on_merge: flag("delete_branch_on_merge"),
    allow_update_branch: flag("allow_update_branch"),
    squash_merge_commit_title: text("squash_merge_commit_title"),
    squash_merge_commit_message: text("squash_merge_commit_message"),
    has_wiki: flag("has_wiki"),
    has_projects: flag("has_projects"),
    secret_scanning: feature("secret_scanning"),
    secret_scanning_push_protection: feature("secret_scanning_push_protection"),
  };
}

const securityFeatureKeys = [
  "secret_scanning",
  "secret_scanning_push_protection",
] as const;

export function readRepositoryFields(
  repo: unknown,
):
  | { readonly ok: true; readonly fields: RepositoryFields }
  | { readonly ok: false; readonly unreadableFields: readonly string[] } {
  const unreadable: string[] = [];
  const booleans = new Map<string, boolean>();
  for (const key of repositoryBooleanKeys) {
    const read = readVisibleBoolean(repo, key);
    if (!read.ok) unreadable.push(read.field);
    else booleans.set(key, read.value);
  }
  const strings = new Map<string, string>();
  for (const key of repositoryStringKeys) {
    const read = readVisibleString(repo, key);
    if (!read.ok) unreadable.push(read.field);
    else strings.set(key, read.value);
  }
  const features = new Map<string, FeatureState>();
  for (const key of securityFeatureKeys) {
    const read = readVisibleFeatureState(repo, key);
    if (!read.ok) unreadable.push(read.field);
    else features.set(key, read.value);
  }
  if (unreadable.length > 0) return { ok: false, unreadableFields: unreadable };
  return {
    ok: true,
    fields: buildRepositoryFields(booleans, strings, features),
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value).sort(compareText);
    const entries = keys.map(
      (key) => `${JSON.stringify(key)}:${stableJson(ownField(value, key))}`,
    );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function pushDiff(
  differences: SettingsDrift[],
  area: SettingsDrift["area"],
  field: string,
  current: unknown,
  wanted: unknown,
): void {
  if (stableJson(current) !== stableJson(wanted))
    differences.push({ area, field, current, wanted });
}

function compareExistingRuleset(
  liveRuleset: Record<string, unknown>,
  normalisedWanted: Record<string, unknown>,
  differences: SettingsDrift[],
  warnings: string[],
): SettingsPlan["rulesetAction"] {
  const normalisedLive = rulesetRecord(liveRuleset);
  const before = differences.length;
  for (const key of [
    "name",
    "target",
    "enforcement",
    "bypass_actors",
    "conditions",
  ] as const) {
    pushDiff(
      differences,
      "ruleset",
      `ruleset.${key}`,
      normalisedLive[key],
      normalisedWanted[key],
    );
  }
  const liveByType = new Map<string, unknown>(
    unknownList(normalisedLive["rules"]).map((rule) => [
      readText(ownField(rule, "type")),
      rule,
    ]),
  );
  const wantedByType = new Map<string, unknown>(
    unknownList(normalisedWanted["rules"]).map((rule) => [
      readText(ownField(rule, "type")),
      rule,
    ]),
  );
  const allTypes = [
    ...new Set([...liveByType.keys(), ...wantedByType.keys()]),
  ].sort(compareText);
  for (const type of allTypes) {
    pushDiff(
      differences,
      "ruleset",
      `ruleset.rules.${type}`,
      liveByType.get(type) ?? null,
      wantedByType.get(type) ?? null,
    );
    if (liveByType.has(type) && !wantedByType.has(type)) {
      warnings.push(
        `Unknown ruleset rule type ${JSON.stringify(type)} is not managed by the template; repo-settings apply would remove it.`,
      );
    }
  }
  return differences.length > before ? "update" : "none";
}

function compareSection(
  area: "repository" | "security" | "actions",
  liveSection: unknown,
  wantedSection: Record<string, unknown>,
  differences: SettingsDrift[],
): void {
  for (const [key, wanted] of Object.entries(wantedSection)) {
    pushDiff(
      differences,
      area,
      `${area}.${key}`,
      ownField(liveSection, key),
      wanted,
    );
  }
}

export function compareSettings(
  live: LiveRepositoryState,
  definition: SettingsDefinition,
  checkContexts: readonly string[],
): SettingsPlan {
  const differences: SettingsDrift[] = [];
  const warnings: string[] = [];

  compareSection(
    "repository",
    live.repository,
    definition.repository,
    differences,
  );
  compareSection("security", live.security, definition.security, differences);
  compareSection("actions", live.actions, definition.actions, differences);

  const wantedRuleset = targetRulesetRecord(definition, checkContexts);
  const normalisedWanted = rulesetRecord(wantedRuleset);
  let rulesetAction: SettingsPlan["rulesetAction"];

  if (live.liveRuleset === undefined) {
    rulesetAction = "create";
    differences.push({
      area: "ruleset",
      field: `ruleset.${definition.ruleset.name}`,
      current: null,
      wanted: normalisedWanted,
    });
  } else {
    rulesetAction = compareExistingRuleset(
      live.liveRuleset,
      normalisedWanted,
      differences,
      warnings,
    );
  }

  const knownChecks = new Set(live.recentChecks);
  for (const context of checkContexts) {
    if (!knownChecks.has(context)) {
      warnings.push(
        `Required status check ${JSON.stringify(context)} has not been seen in recent check runs on ${live.defaultBranch} or recent pull requests; GitHub cannot require a check until it runs.`,
      );
    }
  }

  return {
    differences,
    warnings,
    rulesetAction,
    matchedRulesetId: live.matchedRulesetId,
    wantedRuleset,
    manualChecklist: definition.manual_checklist,
    admin: live.admin,
  };
}

export function formatDriftLine(diff: SettingsDrift): string {
  return `${diff.field}: ${JSON.stringify(diff.current)} -> ${JSON.stringify(diff.wanted)}`;
}
