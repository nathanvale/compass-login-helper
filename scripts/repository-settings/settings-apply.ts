import {
  type RepositoryTarget,
  type SeamResult,
  type SettingsSeam,
} from "./github-seam.ts";
import {
  mergeConflictError,
  readSettingsDefinition,
  type SettingsDefinition,
} from "./settings-definition.ts";
import { candidateRulesetRefusal } from "./settings-refusal.ts";
import { readWorkflowChecks } from "./workflow-checks.ts";
import { compareSettings, type SettingsPlan } from "./settings-drift.ts";
import {
  readLiveSettings,
  readRuleSuites,
  repoBase,
  type SettingsRefusal,
  type SettingsRefusalKind,
} from "./settings-read.ts";

export { readRuleSuites, type SettingsRefusal, type SettingsRefusalKind };

export type PlanOutcome =
  | {
      readonly ok: true;
      readonly plan: SettingsPlan;
      readonly slug: RepositoryTarget;
      readonly definition: SettingsDefinition;
      readonly checkContexts: readonly string[];
    }
  | SettingsRefusal;

export async function verifySettingsReadBack(
  seam: SettingsSeam,
  slug: RepositoryTarget,
  definition: SettingsDefinition,
  checkContexts: readonly string[],
): Promise<PlanOutcome> {
  const live = await readLiveSettings(seam, slug, definition);
  if (!live.ok) return live;
  const [candidate, ...otherCandidates] = live.live.candidateRulesets;
  if (live.live.liveRuleset === undefined && candidate !== undefined)
    return candidateRulesetRefusal(slug, definition.ruleset.name, [
      candidate,
      ...otherCandidates,
    ]);
  const plan = compareSettings(live.live, definition, checkContexts);
  return { ok: true, plan, slug, definition, checkContexts };
}

export async function planRepositorySettings(
  root: string,
  seam: SettingsSeam,
  slug: RepositoryTarget,
): Promise<PlanOutcome> {
  let definition: SettingsDefinition;
  let checkContexts: readonly string[];
  try {
    definition = readSettingsDefinition(root);
    checkContexts = readWorkflowChecks(root);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      kind: "invalid-definition",
      message,
      repair:
        "fix repository-settings.json and .github/workflows/ci.yml, then rerun bun run repo-settings --plan.",
    };
  }

  const conflict = mergeConflictError(definition);
  if (conflict !== undefined)
    return {
      ok: false,
      kind: "merge-method-conflict",
      message: conflict,
      repair:
        "align repository merge methods with ruleset.pull_request.allowed_merge_methods in repository-settings.json.",
    };

  return await verifySettingsReadBack(seam, slug, definition, checkContexts);
}

const defaultApplyCommand = "bun run repo-settings apply";

function writeFailure(
  slug: RepositoryTarget,
  action: string,
  response: SeamResult,
  applyCommand: string,
): SettingsRefusal {
  if (response.status === 403 || response.status === 404)
    return {
      ok: false,
      kind: "not-admin",
      message: `${action} on ${slug.repositoryOwner}/${slug.name} was refused (HTTP ${String(response.status)}): ${response.message ?? "insufficient permissions"}.`,
      repair: `sign in as an account with admin on ${slug.repositoryOwner}/${slug.name}, then rerun ${applyCommand}.`,
    };
  return {
    ok: false,
    kind: "api-failed",
    message: `${action} failed (HTTP ${String(response.status)}): ${response.message ?? "unknown error"}.`,
    repair: `resolve the GitHub API error on ${slug.repositoryOwner}/${slug.name} and rerun ${applyCommand}.`,
  };
}

async function applyWrite(
  seam: SettingsSeam,
  slug: RepositoryTarget,
  method: "PATCH" | "POST" | "PUT" | "DELETE",
  endpoint: string,
  applyCommand: string,
  payload?: unknown,
): Promise<SettingsRefusal | undefined> {
  const res = await seam.request(method, endpoint, payload);
  return res.status >= 200 && res.status < 300
    ? undefined
    : writeFailure(slug, `${method} ${endpoint}`, res, applyCommand);
}

export async function applySettingsPlan(
  seam: SettingsSeam,
  slug: RepositoryTarget,
  definition: SettingsDefinition,
  plan: SettingsPlan,
  applyCommand = defaultApplyCommand,
): Promise<SettingsRefusal | undefined> {
  const base = repoBase(slug);
  const changedFields = new Set(plan.differences.map((diff) => diff.field));
  const writes: readonly (readonly [
    boolean,
    "PATCH" | "POST" | "PUT" | "DELETE",
    string,
    unknown?,
  ])[] = [
    [
      plan.differences.some((diff) => diff.area === "repository"),
      "PATCH",
      base,
      {
        allow_merge_commit: definition.repository.allow_merge_commit,
        allow_squash_merge: definition.repository.allow_squash_merge,
        allow_rebase_merge: definition.repository.allow_rebase_merge,
        allow_auto_merge: definition.repository.allow_auto_merge,
        delete_branch_on_merge: definition.repository.delete_branch_on_merge,
        allow_update_branch: definition.repository.allow_update_branch,
        squash_merge_commit_title:
          definition.repository.squash_merge_commit_title,
        squash_merge_commit_message:
          definition.repository.squash_merge_commit_message,
        has_wiki: definition.repository.has_wiki,
        has_projects: definition.repository.has_projects,
        security_and_analysis: {
          secret_scanning: { status: definition.repository.secret_scanning },
          secret_scanning_push_protection: {
            status: definition.repository.secret_scanning_push_protection,
          },
        },
      },
    ],
    [
      changedFields.has("security.vulnerability_alerts"),
      definition.security.vulnerability_alerts ? "PUT" : "DELETE",
      `${base}/vulnerability-alerts`,
    ],
    [
      changedFields.has("security.automated_security_fixes"),
      definition.security.automated_security_fixes ? "PUT" : "DELETE",
      `${base}/automated-security-fixes`,
    ],
    [
      changedFields.has("security.private_vulnerability_reporting"),
      definition.security.private_vulnerability_reporting ? "PUT" : "DELETE",
      `${base}/private-vulnerability-reporting`,
    ],
    [
      changedFields.has("actions.default_workflow_permissions") ||
        changedFields.has("actions.can_approve_pull_request_reviews"),
      "PUT",
      `${base}/actions/permissions/workflow`,
      {
        default_workflow_permissions:
          definition.actions.default_workflow_permissions,
        can_approve_pull_request_reviews:
          definition.actions.can_approve_pull_request_reviews,
      },
    ],
    [
      changedFields.has("actions.fork_pr_contributor_approval"),
      "PUT",
      `${base}/actions/permissions/fork-pr-contributor-approval`,
      { approval_policy: definition.actions.fork_pr_contributor_approval },
    ],
    [
      changedFields.has("actions.artifact_and_log_retention_days"),
      "PUT",
      `${base}/actions/permissions/artifact-and-log-retention`,
      { days: definition.actions.artifact_and_log_retention_days },
    ],
    [
      plan.rulesetAction === "create",
      "POST",
      `${base}/rulesets`,
      plan.wantedRuleset,
    ],
    [
      plan.rulesetAction === "update" && plan.matchedRulesetId !== undefined,
      "PUT",
      `${base}/rulesets/${String(plan.matchedRulesetId ?? 0)}`,
      plan.wantedRuleset,
    ],
  ];

  for (const [needed, method, endpoint, payload] of writes) {
    if (!needed) continue;
    const failure = await applyWrite(
      seam,
      slug,
      method,
      endpoint,
      applyCommand,
      payload,
    );
    if (failure !== undefined) return failure;
  }
  return undefined;
}
