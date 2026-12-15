import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SETTINGS_DEFINITION_FILE = "repository-settings.json";

export type FeatureState = "enabled" | "disabled";

export type RepositoryFields = {
  readonly allow_merge_commit: boolean;
  readonly allow_squash_merge: boolean;
  readonly allow_rebase_merge: boolean;
  readonly allow_auto_merge: boolean;
  readonly delete_branch_on_merge: boolean;
  readonly allow_update_branch: boolean;
  readonly squash_merge_commit_title: string;
  readonly squash_merge_commit_message: string;
  readonly has_wiki: boolean;
  readonly has_projects: boolean;
  readonly secret_scanning: FeatureState;
  readonly secret_scanning_push_protection: FeatureState;
};

export type AdvisoryFields = {
  readonly vulnerability_alerts: boolean;
  readonly automated_security_fixes: boolean;
  readonly private_vulnerability_reporting: boolean;
};

export type WorkflowPermission = "read" | "write";

export type ActionsFields = {
  readonly default_workflow_permissions: WorkflowPermission;
  readonly can_approve_pull_request_reviews: boolean;
  readonly fork_pr_contributor_approval: string;
  readonly artifact_and_log_retention_days: number;
};

export type PullRequestParameters = {
  readonly allowed_merge_methods: readonly string[];
  readonly dismiss_stale_reviews_on_push: boolean;
  readonly require_code_owner_review: boolean;
  readonly require_last_push_approval: boolean;
  readonly required_approving_review_count: number;
  readonly required_review_thread_resolution: boolean;
  readonly required_reviewers: readonly unknown[];
};

export type ReviewParameters = {
  readonly review_draft_pull_requests: boolean;
  readonly review_on_push: boolean;
};

const bypassActorTypes = [
  "Integration",
  "OrganizationAdmin",
  "RepositoryRole",
  "Team",
  "DeployKey",
] as const;
export type BypassActorType = (typeof bypassActorTypes)[number];

const bypassModes = ["always", "pull_request", "exempt"] as const;
export type BypassMode = (typeof bypassModes)[number];

export type BypassActor = {
  readonly actor_id?: number | null;
  readonly actor_type: BypassActorType;
  readonly bypass_mode?: BypassMode;
};

export type RulesetDefinition = {
  readonly name: string;
  readonly target: string;
  readonly enforcement: string;
  readonly bypass_actors: readonly BypassActor[];
  readonly conditions: {
    readonly ref_name: {
      readonly include: readonly string[];
      readonly exclude: readonly string[];
    };
  };
  readonly required_status_checks_integration_id: number;
  readonly strict_required_status_checks_policy: boolean;
  readonly do_not_enforce_on_create: boolean;
  readonly pull_request: PullRequestParameters;
  readonly copilot_code_review: ReviewParameters;
};

export type SettingsDefinition = {
  readonly repository: RepositoryFields;
  readonly security: AdvisoryFields;
  readonly actions: ActionsFields;
  readonly ruleset: RulesetDefinition;
  readonly manual_checklist: readonly string[];
};

export type RequiredCheck = {
  readonly context: string;
  readonly integration_id: number;
};

export type RulesetRule =
  | { readonly type: "deletion" }
  | { readonly type: "non_fast_forward" }
  | {
      readonly type: "pull_request";
      readonly parameters: PullRequestParameters;
    }
  | {
      readonly type: "required_status_checks";
      readonly parameters: {
        readonly do_not_enforce_on_create: boolean;
        readonly strict_required_status_checks_policy: boolean;
        readonly required_status_checks: readonly RequiredCheck[];
      };
    }
  | {
      readonly type: "copilot_code_review";
      readonly parameters: ReviewParameters;
    };

export type RulesetRecord = {
  readonly name: string;
  readonly target: string;
  readonly enforcement: string;
  readonly bypass_actors: readonly BypassActor[];
  readonly conditions: RulesetDefinition["conditions"];
  readonly rules: readonly RulesetRule[];
};

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ownField(value: unknown, key: string): unknown {
  return isPlainRecord(value)
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}

export function readText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function unknownList(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? Array.from<unknown>(value) : [];
}

function definitionError(detail: string, repair: string): Error {
  return new Error(
    `${SETTINGS_DEFINITION_FILE}: ${detail}. Repair: ${repair} in ${SETTINGS_DEFINITION_FILE}.`,
  );
}

function recordObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value))
    throw definitionError(
      `${label} must be a JSON object`,
      `restore ${SETTINGS_DEFINITION_FILE} from the template`,
    );
  return Object.fromEntries(Object.entries(value));
}

function parseAllowedText<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  const matched = allowed.find((item) => item === value);
  if (matched !== undefined) return matched;
  throw definitionError(
    `${label} must be one of ${allowed.join(", ")}`,
    `set ${label}`,
  );
}

function sectionReader(object: Record<string, unknown>, section: string) {
  return {
    bool(key: string): boolean {
      const value = object[key];
      if (typeof value !== "boolean")
        throw definitionError(
          `${section}.${key} must be a boolean`,
          `set ${section}.${key} to true or false`,
        );
      return value;
    },
    str(key: string): string {
      const value = object[key];
      if (typeof value !== "string" || value.trim() === "")
        throw definitionError(
          `${section}.${key} must be a non-empty string`,
          `set ${section}.${key}`,
        );
      return value;
    },
    int(key: string): number {
      const value = object[key];
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0
      )
        throw definitionError(
          `${section}.${key} must be a non-negative integer`,
          `set ${section}.${key}`,
        );
      return value;
    },
    feature: (key: string): FeatureState =>
      parseAllowedText(
        object[key],
        ["enabled", "disabled"],
        `${section}.${key}`,
      ),
    permission: (key: string): WorkflowPermission =>
      parseAllowedText(object[key], ["read", "write"], `${section}.${key}`),
  };
}

function requireStringList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw definitionError(
      `${label} must be an array of strings`,
      `fix ${label}`,
    );
  return value.filter((item): item is string => typeof item === "string");
}

const bypassActorKeys = new Set(["actor_id", "actor_type", "bypass_mode"]);
const bypassActorsRequiringId = new Set<BypassActorType>([
  "Integration",
  "RepositoryRole",
  "Team",
]);

function parseOptionalActorId(
  value: unknown,
  actorType: BypassActorType,
  label: string,
): number | null | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return value;
  const required = bypassActorsRequiringId.has(actorType);
  if ((value === undefined || value === null) && !required) return value;
  throw definitionError(
    `${label}.actor_id must be a non-negative integer${required ? ` for ${actorType}` : " or null"}`,
    `fix ${label}.actor_id`,
  );
}

function parseBypassActor(value: unknown, label: string): BypassActor {
  if (!isPlainRecord(value))
    throw definitionError(`${label} must be a JSON object`, `fix ${label}`);
  const badKey = Object.keys(value).find((key) => !bypassActorKeys.has(key));
  if (badKey !== undefined)
    throw definitionError(
      `${label} has unknown field ${JSON.stringify(badKey)}`,
      `remove ${badKey} from ${label}`,
    );
  const actorType = parseAllowedText(
    ownField(value, "actor_type"),
    bypassActorTypes,
    `${label}.actor_type`,
  );
  const actorId = parseOptionalActorId(
    ownField(value, "actor_id"),
    actorType,
    label,
  );
  const rawMode = ownField(value, "bypass_mode");
  const mode =
    rawMode === undefined
      ? undefined
      : parseAllowedText(rawMode, bypassModes, `${label}.bypass_mode`);
  return {
    actor_type: actorType,
    ...(actorId !== undefined ? { actor_id: actorId } : {}),
    ...(mode !== undefined ? { bypass_mode: mode } : {}),
  };
}

function requireBypassActors(
  value: unknown,
  label: string,
): readonly BypassActor[] {
  if (!Array.isArray(value))
    throw definitionError(`${label} must be an array`, `fix ${label}`);
  return Array.from<unknown>(value).map((entry, index) =>
    parseBypassActor(entry, `${label}[${String(index)}]`),
  );
}

function requireArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value))
    throw definitionError(`${label} must be an array`, `fix ${label}`);
  return Array.from<unknown>(value);
}

function parseSettingsDefinition(raw: unknown): SettingsDefinition {
  const root = recordObject(raw, SETTINGS_DEFINITION_FILE);
  const rulesetObj = recordObject(root["ruleset"], "ruleset");
  const refName = recordObject(
    recordObject(rulesetObj["conditions"], "ruleset.conditions")["ref_name"],
    "ruleset.conditions.ref_name",
  );
  const prObj = recordObject(
    rulesetObj["pull_request"],
    "ruleset.pull_request",
  );
  const sec = (parent: Record<string, unknown>, key: string, label = key) =>
    sectionReader(recordObject(parent[key], label), label);
  const repo = sec(root, "repository");
  const security = sec(root, "security");
  const actions = sec(root, "actions");
  const ruleset = sectionReader(rulesetObj, "ruleset");
  const pr = sectionReader(prObj, "ruleset.pull_request");
  const copilot = sec(
    rulesetObj,
    "copilot_code_review",
    "ruleset.copilot_code_review",
  );

  return {
    repository: {
      allow_merge_commit: repo.bool("allow_merge_commit"),
      allow_squash_merge: repo.bool("allow_squash_merge"),
      allow_rebase_merge: repo.bool("allow_rebase_merge"),
      allow_auto_merge: repo.bool("allow_auto_merge"),
      delete_branch_on_merge: repo.bool("delete_branch_on_merge"),
      allow_update_branch: repo.bool("allow_update_branch"),
      squash_merge_commit_title: repo.str("squash_merge_commit_title"),
      squash_merge_commit_message: repo.str("squash_merge_commit_message"),
      has_wiki: repo.bool("has_wiki"),
      has_projects: repo.bool("has_projects"),
      secret_scanning: repo.feature("secret_scanning"),
      secret_scanning_push_protection: repo.feature(
        "secret_scanning_push_protection",
      ),
    },
    security: {
      vulnerability_alerts: security.bool("vulnerability_alerts"),
      automated_security_fixes: security.bool("automated_security_fixes"),
      private_vulnerability_reporting: security.bool(
        "private_vulnerability_reporting",
      ),
    },
    actions: {
      default_workflow_permissions: actions.permission(
        "default_workflow_permissions",
      ),
      can_approve_pull_request_reviews: actions.bool(
        "can_approve_pull_request_reviews",
      ),
      fork_pr_contributor_approval: actions.str("fork_pr_contributor_approval"),
      artifact_and_log_retention_days: actions.int(
        "artifact_and_log_retention_days",
      ),
    },
    ruleset: {
      name: ruleset.str("name"),
      target: ruleset.str("target"),
      enforcement: ruleset.str("enforcement"),
      bypass_actors: requireBypassActors(
        rulesetObj["bypass_actors"],
        "ruleset.bypass_actors",
      ),
      conditions: {
        ref_name: {
          include: requireStringList(
            refName["include"],
            "ruleset.conditions.ref_name.include",
          ),
          exclude: requireStringList(
            refName["exclude"],
            "ruleset.conditions.ref_name.exclude",
          ),
        },
      },
      required_status_checks_integration_id: ruleset.int(
        "required_status_checks_integration_id",
      ),
      strict_required_status_checks_policy: ruleset.bool(
        "strict_required_status_checks_policy",
      ),
      do_not_enforce_on_create: ruleset.bool("do_not_enforce_on_create"),
      pull_request: {
        allowed_merge_methods: requireStringList(
          prObj["allowed_merge_methods"],
          "ruleset.pull_request.allowed_merge_methods",
        ),
        dismiss_stale_reviews_on_push: pr.bool("dismiss_stale_reviews_on_push"),
        require_code_owner_review: pr.bool("require_code_owner_review"),
        require_last_push_approval: pr.bool("require_last_push_approval"),
        required_approving_review_count: pr.int(
          "required_approving_review_count",
        ),
        required_review_thread_resolution: pr.bool(
          "required_review_thread_resolution",
        ),
        required_reviewers: requireArray(
          prObj["required_reviewers"],
          "ruleset.pull_request.required_reviewers",
        ),
      },
      copilot_code_review: {
        review_draft_pull_requests: copilot.bool("review_draft_pull_requests"),
        review_on_push: copilot.bool("review_on_push"),
      },
    },
    manual_checklist: requireStringList(
      root["manual_checklist"],
      "manual_checklist",
    ),
  };
}

export function readSettingsDefinition(root: string): SettingsDefinition {
  const file = join(root, SETTINGS_DEFINITION_FILE);
  if (!existsSync(file))
    throw new Error(
      `${SETTINGS_DEFINITION_FILE} is missing from ${root}. Repair: restore ${SETTINGS_DEFINITION_FILE} from the template.`,
    );
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  return parseSettingsDefinition(parsed);
}

export function mergeConflictError(
  definition: SettingsDefinition,
): string | undefined {
  const { repository: r, ruleset } = definition;
  const sortedRepo = [
    ...(r.allow_merge_commit ? ["merge"] : []),
    ...(r.allow_squash_merge ? ["squash"] : []),
    ...(r.allow_rebase_merge ? ["rebase"] : []),
  ].sort(compareText);
  const rulesetMethods = [...ruleset.pull_request.allowed_merge_methods].sort(
    compareText,
  );
  if (
    sortedRepo.length === rulesetMethods.length &&
    sortedRepo.every((method, index) => method === rulesetMethods[index])
  )
    return undefined;
  return `Repository merge methods (${sortedRepo.join(", ") || "none"}) disagree with ruleset pull_request.allowed_merge_methods (${rulesetMethods.join(", ") || "none"}). Repair: align allow_merge_commit, allow_squash_merge, allow_rebase_merge and ruleset.pull_request.allowed_merge_methods in ${SETTINGS_DEFINITION_FILE}.`;
}

export function targetRulesetRecord(
  definition: SettingsDefinition,
  checkContexts: readonly string[],
): RulesetRecord {
  const { ruleset } = definition;
  const { pull_request: pr, copilot_code_review: copilot } = ruleset;
  const checks = [...checkContexts].sort(compareText).map((context) => ({
    context,
    integration_id: ruleset.required_status_checks_integration_id,
  }));
  const rules: RulesetRule[] = [
    { type: "copilot_code_review", parameters: { ...copilot } },
    { type: "deletion" },
    { type: "non_fast_forward" },
    {
      type: "pull_request",
      parameters: {
        ...pr,
        allowed_merge_methods: [...pr.allowed_merge_methods].sort(compareText),
        required_reviewers: [...pr.required_reviewers],
      },
    },
    {
      type: "required_status_checks",
      parameters: {
        do_not_enforce_on_create: ruleset.do_not_enforce_on_create,
        strict_required_status_checks_policy:
          ruleset.strict_required_status_checks_policy,
        required_status_checks: checks,
      },
    },
  ];
  return {
    name: ruleset.name,
    target: ruleset.target,
    enforcement: ruleset.enforcement,
    bypass_actors: ruleset.bypass_actors.map((actor) => ({ ...actor })),
    conditions: {
      ref_name: {
        include: [...ruleset.conditions.ref_name.include],
        exclude: [...ruleset.conditions.ref_name.exclude],
      },
    },
    rules,
  };
}
