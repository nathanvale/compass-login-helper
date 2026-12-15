import {
  compareText,
  isPlainRecord,
  ownField,
  readText,
  unknownList,
} from "./settings-definition.ts";

function pushUnique(list: string[], field: string): void {
  if (!list.includes(field)) list.push(field);
}

const pullRequestBooleanKeys = [
  "dismiss_stale_reviews_on_push",
  "require_code_owner_review",
  "require_last_push_approval",
  "required_review_thread_resolution",
] as const;

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function validatePullRequestLists(
  parameters: Record<string, unknown>,
  unreadable: string[],
): void {
  const methods = ownField(parameters, "allowed_merge_methods");
  if (methods !== undefined && !isStringArray(methods)) {
    unreadable.push(
      "ruleset.rules.pull_request.parameters.allowed_merge_methods",
    );
  }
  const reviewers = ownField(parameters, "required_reviewers");
  if (reviewers !== undefined && !Array.isArray(reviewers)) {
    unreadable.push("ruleset.rules.pull_request.parameters.required_reviewers");
  }
}

function validatePullRequestRule(
  parameters: unknown,
  unreadable: string[],
): void {
  if (!isPlainRecord(parameters)) {
    unreadable.push("ruleset.rules.pull_request.parameters");
    return;
  }
  for (const key of pullRequestBooleanKeys) {
    if (typeof ownField(parameters, key) !== "boolean")
      unreadable.push(`ruleset.rules.pull_request.parameters.${key}`);
  }
  const reviewCount = ownField(parameters, "required_approving_review_count");
  if (!isNonNegativeInteger(reviewCount)) {
    unreadable.push(
      "ruleset.rules.pull_request.parameters.required_approving_review_count",
    );
  }
  validatePullRequestLists(parameters, unreadable);
}

function validateRequiredStatusCheckEntries(
  checks: readonly unknown[],
  unreadable: string[],
): void {
  const prefix =
    "ruleset.rules.required_status_checks.parameters.required_status_checks";
  for (const entry of checks) {
    if (!isPlainRecord(entry)) {
      pushUnique(unreadable, prefix);
      continue;
    }
    const context = ownField(entry, "context");
    if (typeof context !== "string" || context.trim() === "")
      pushUnique(unreadable, `${prefix}.context`);
    const integrationId = ownField(entry, "integration_id");
    if (
      integrationId !== undefined &&
      integrationId !== null &&
      !isNonNegativeInteger(integrationId)
    ) {
      pushUnique(unreadable, `${prefix}.integration_id`);
    }
  }
}

function validateRequiredChecksRule(
  parameters: unknown,
  unreadable: string[],
): void {
  if (!isPlainRecord(parameters)) {
    unreadable.push("ruleset.rules.required_status_checks.parameters");
    return;
  }
  if (
    typeof ownField(parameters, "strict_required_status_checks_policy") !==
    "boolean"
  ) {
    unreadable.push(
      "ruleset.rules.required_status_checks.parameters.strict_required_status_checks_policy",
    );
  }
  const enforceOnCreate = ownField(parameters, "do_not_enforce_on_create");
  if (enforceOnCreate !== undefined && typeof enforceOnCreate !== "boolean") {
    unreadable.push(
      "ruleset.rules.required_status_checks.parameters.do_not_enforce_on_create",
    );
  }
  const checks = ownField(parameters, "required_status_checks");
  if (!Array.isArray(checks)) {
    unreadable.push(
      "ruleset.rules.required_status_checks.parameters.required_status_checks",
    );
    return;
  }
  validateRequiredStatusCheckEntries(checks, unreadable);
}

function validateCopilotRule(parameters: unknown, unreadable: string[]): void {
  if (!isPlainRecord(parameters)) {
    unreadable.push("ruleset.rules.copilot_code_review.parameters");
    return;
  }
  if (typeof ownField(parameters, "review_draft_pull_requests") !== "boolean") {
    unreadable.push(
      "ruleset.rules.copilot_code_review.parameters.review_draft_pull_requests",
    );
  }
  if (typeof ownField(parameters, "review_on_push") !== "boolean") {
    unreadable.push(
      "ruleset.rules.copilot_code_review.parameters.review_on_push",
    );
  }
}

function validateConditions(
  raw: Record<string, unknown>,
  unreadable: string[],
): void {
  const conditions = ownField(raw, "conditions");
  if (!isPlainRecord(conditions)) {
    unreadable.push("ruleset.conditions");
    return;
  }
  const refName = ownField(conditions, "ref_name");
  if (!isPlainRecord(refName)) {
    unreadable.push("ruleset.conditions.ref_name");
    return;
  }
  if (!isStringArray(ownField(refName, "include"))) {
    unreadable.push("ruleset.conditions.ref_name.include");
  }
  if (!isStringArray(ownField(refName, "exclude"))) {
    unreadable.push("ruleset.conditions.ref_name.exclude");
  }
}

export function checkLiveRuleset(raw: unknown): readonly string[] {
  const unreadable: string[] = [];
  if (!isPlainRecord(raw)) return ["ruleset"];
  if (!Array.isArray(ownField(raw, "bypass_actors")))
    unreadable.push("ruleset.bypass_actors");
  validateConditions(raw, unreadable);
  const rules = ownField(raw, "rules");
  if (!Array.isArray(rules)) {
    unreadable.push("ruleset.rules");
    return unreadable;
  }
  for (const rule of rules) {
    if (!isPlainRecord(rule)) {
      unreadable.push("ruleset.rules");
      continue;
    }
    const type = ownField(rule, "type");
    if (typeof type !== "string" || type.trim() === "") {
      pushUnique(unreadable, "ruleset.rules.type");
      continue;
    }
    const parameters = ownField(rule, "parameters");
    if (type === "pull_request")
      validatePullRequestRule(parameters, unreadable);
    else if (type === "required_status_checks")
      validateRequiredChecksRule(parameters, unreadable);
    else if (type === "copilot_code_review")
      validateCopilotRule(parameters, unreadable);
  }
  return unreadable;
}

function normalisePullRequestParameters(
  parameters: unknown,
): Record<string, unknown> {
  const methodsRaw = ownField(parameters, "allowed_merge_methods");
  const allowedMethods = Array.isArray(methodsRaw)
    ? methodsRaw
        .filter((item): item is string => typeof item === "string")
        .sort(compareText)
    : [];
  const reviewersRaw = ownField(parameters, "required_reviewers");
  return {
    allowed_merge_methods: allowedMethods,
    dismiss_stale_reviews_on_push: Boolean(
      ownField(parameters, "dismiss_stale_reviews_on_push"),
    ),
    require_code_owner_review: Boolean(
      ownField(parameters, "require_code_owner_review"),
    ),
    require_last_push_approval: Boolean(
      ownField(parameters, "require_last_push_approval"),
    ),
    required_approving_review_count: Number(
      ownField(parameters, "required_approving_review_count") ?? 0,
    ),
    required_review_thread_resolution: Boolean(
      ownField(parameters, "required_review_thread_resolution"),
    ),
    required_reviewers: unknownList(reviewersRaw),
  };
}

function normaliseRequiredStatusChecks(
  parameters: unknown,
): Record<string, unknown> {
  const rawChecks = unknownList(ownField(parameters, "required_status_checks"));
  const checks = rawChecks
    .map((entry) => {
      const integrationId = ownField(entry, "integration_id");
      return {
        context: readText(ownField(entry, "context")),
        integration_id:
          integrationId === undefined || integrationId === null
            ? null
            : Number(integrationId),
      };
    })
    .sort((left, right) => compareText(left.context, right.context));
  return {
    do_not_enforce_on_create: Boolean(
      ownField(parameters, "do_not_enforce_on_create"),
    ),
    strict_required_status_checks_policy: Boolean(
      ownField(parameters, "strict_required_status_checks_policy"),
    ),
    required_status_checks: checks,
  };
}

function normaliseCopilotParameters(
  parameters: unknown,
): Record<string, unknown> {
  return {
    review_draft_pull_requests: Boolean(
      ownField(parameters, "review_draft_pull_requests"),
    ),
    review_on_push: Boolean(ownField(parameters, "review_on_push")),
  };
}

function normaliseRule(rule: unknown): Record<string, unknown> {
  const type = readText(ownField(rule, "type"));
  const parameters = ownField(rule, "parameters");
  if (type === "pull_request")
    return { type, parameters: normalisePullRequestParameters(parameters) };
  if (type === "required_status_checks")
    return { type, parameters: normaliseRequiredStatusChecks(parameters) };
  if (type === "copilot_code_review")
    return { type, parameters: normaliseCopilotParameters(parameters) };
  if (parameters === undefined) return { type };
  return { type, parameters };
}

export function rulesetRecord(raw: unknown): Record<string, unknown> {
  const conditions = ownField(raw, "conditions");
  const refName = ownField(conditions, "ref_name");
  const includeRaw = ownField(refName, "include");
  const excludeRaw = ownField(refName, "exclude");
  const bypassRaw = ownField(raw, "bypass_actors");
  const rulesRaw = unknownList(ownField(raw, "rules"));

  const include = Array.isArray(includeRaw)
    ? includeRaw
        .filter((item): item is string => typeof item === "string")
        .sort(compareText)
    : [];
  const exclude = Array.isArray(excludeRaw)
    ? excludeRaw
        .filter((item): item is string => typeof item === "string")
        .sort(compareText)
    : [];
  const rules = rulesRaw
    .map(normaliseRule)
    .sort((left, right) =>
      compareText(readText(left["type"]), readText(right["type"])),
    );

  return {
    name: readText(ownField(raw, "name")),
    target: readText(ownField(raw, "target")),
    enforcement: readText(ownField(raw, "enforcement")),
    bypass_actors: unknownList(bypassRaw),
    conditions: {
      ref_name: { include, exclude },
    },
    rules,
  };
}
