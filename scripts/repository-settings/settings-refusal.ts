import type { RepositoryTarget, SeamResult } from "./github-seam.ts";
import type { RulesetSummary } from "./ruleset-read.ts";
import type { SettingsDrift } from "./settings-drift.ts";

export type SettingsRefusalKind =
  | "not-authenticated"
  | "not-admin"
  | "plan-limit"
  | "duplicate-ruleset"
  | "candidate-ruleset"
  | "unreadable-field"
  | "merge-method-conflict"
  | "readback-mismatch"
  | "rule-suites-forbidden"
  | "invalid-definition"
  | "api-failed";

export type SettingsRefusal = {
  readonly ok: false;
  readonly kind: SettingsRefusalKind;
  readonly message: string;
  readonly repair: string;
  readonly remaining?: readonly SettingsDrift[];
};

export const repoBase = (slug: RepositoryTarget): string =>
  `/repos/${slug.repositoryOwner}/${slug.name}`;

export const repoLabel = (slug: RepositoryTarget): string =>
  `${slug.repositoryOwner}/${slug.name}`;

const isMissingGhError = (response: SeamResult): boolean =>
  response.status === 0 &&
  /gh executable not found|executable not found in \$path: "gh"/i.test(
    response.message ?? "",
  );

function isAuthError(response: SeamResult): boolean {
  if (response.status === 401) return true;
  const text = (response.message ?? "").toLowerCase();
  return (
    text.includes("not logged into") ||
    text.includes("gh auth login") ||
    text.includes("gh_token") ||
    text.includes("github_token") ||
    text.includes("bad credentials") ||
    text.includes("authentication")
  );
}

const cleanDetail = (value: string | undefined, fallback: string) =>
  (value ?? fallback).replace(/\s+/g, " ").trim();

export const refusal = (
  kind: SettingsRefusalKind,
  message: string,
  repair: string,
): SettingsRefusal => ({ ok: false, kind, message, repair });

export function commandSeamRefusal(
  slug: RepositoryTarget,
  response: SeamResult,
): SettingsRefusal | undefined {
  if (isMissingGhError(response))
    return refusal(
      "api-failed",
      `GitHub CLI (gh) is not installed or not on PATH: ${cleanDetail(response.message, "gh not found")}.`,
      "install GitHub CLI (gh) and run gh auth login, then rerun bun run repo-settings.",
    );
  if (isAuthError(response))
    return refusal(
      "not-authenticated",
      `GitHub authentication failed reading ${repoLabel(slug)}: ${cleanDetail(response.message, "not signed in")}.`,
      "run gh auth login or set GH_TOKEN, then rerun bun run repo-settings.",
    );
  return undefined;
}

export function requestFailedRefusal(
  action: string,
  response: SeamResult,
  repair: string,
): SettingsRefusal {
  return refusal(
    "api-failed",
    `${action} failed (HTTP ${String(response.status)}): ${response.message ?? "unknown error"}.`,
    repair,
  );
}

export type RepairTargetFlags = {
  readonly repo?: string | undefined;
  readonly root?: string | undefined;
  readonly fixtures?: string | undefined;
};

const SAFE_UNQUOTED_SHELL_WORD = /^[A-Za-z0-9_./:@%+,-]+$/;

function formatFlagValue(value: string): string {
  return SAFE_UNQUOTED_SHELL_WORD.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}

function formatTargetFlags(flags?: RepairTargetFlags): string {
  if (flags === undefined) return "";
  const parts: string[] = [];
  if (flags.repo !== undefined)
    parts.push(`--repo ${formatFlagValue(flags.repo)}`);
  if (flags.root !== undefined)
    parts.push(`--root ${formatFlagValue(flags.root)}`);
  if (flags.fixtures !== undefined)
    parts.push(`--fixtures ${formatFlagValue(flags.fixtures)}`);
  return parts.join(" ");
}

export function formatRepairCommand(
  baseCommand: string,
  flags?: RepairTargetFlags,
): string {
  const suffix = formatTargetFlags(flags);
  return suffix === "" ? baseCommand : `${baseCommand} ${suffix}`;
}

export function formatRepairTargetFlags(
  repair: string,
  flags?: RepairTargetFlags,
): string {
  const suffix = formatTargetFlags(flags);
  if (suffix === "") return repair;
  return repair.replace(
    /bun run repo-settings(?:\s+(?:apply|--apply|--plan|--explain))?(\s+--(?:repo|root|fixtures)\b)?/g,
    (match, existingFlag: string | undefined) =>
      existingFlag === undefined ? `${match} ${suffix}` : match,
  );
}

export function unreadableFieldsRefusal(
  slug: RepositoryTarget,
  fields: readonly string[],
): SettingsRefusal {
  const repo = repoLabel(slug);
  return refusal(
    "unreadable-field",
    `Cannot read repository settings fields (${fields.join(", ")}) on ${repo}: token needs admin or Contents read.`,
    `sign in as an account with admin or Contents read on ${repo}, then rerun bun run repo-settings.`,
  );
}

const describeRuleset = (ruleset: RulesetSummary): string =>
  `ruleset ${JSON.stringify(ruleset.name)} (id ${String(ruleset.id)})`;

export function candidateRulesetRefusal(
  slug: RepositoryTarget,
  wantedName: string,
  candidates: readonly [RulesetSummary, ...RulesetSummary[]],
): SettingsRefusal {
  const named = candidates.map(describeRuleset).join(", ");
  const wanted = JSON.stringify(wantedName);
  const verb = candidates.length === 1 ? "has" : "have";
  const repair =
    candidates.length === 1
      ? `rename ${named} to ${wanted} so the next run updates it, or delete it, then rerun bun run repo-settings.`
      : `rename one of ${named} to ${wanted} so the next run updates it, and delete the others, then rerun bun run repo-settings.`;
  return refusal(
    "candidate-ruleset",
    `No ruleset named ${wanted} on ${repoLabel(slug)}, but ${named} ${verb} the same target and conditions; repo-settings will not adopt it or create a second ruleset beside it.`,
    repair,
  );
}
