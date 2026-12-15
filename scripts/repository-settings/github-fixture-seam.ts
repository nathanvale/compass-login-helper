import type { SeamAction, SeamResult, SettingsSeam } from "./github-seam.ts";
import { readText } from "./settings-definition.ts";

export type FixtureState = {
  repository: Record<string, unknown>;
  rulesets?: Record<string, unknown>[];
  rulesets_status?: number;
  rulesets_message?: string;
  vulnerability_alerts?: { enabled: boolean };
  automated_security_fixes?: { enabled: boolean };
  private_vulnerability_reporting?: { enabled: boolean };
  workflow_permissions?: {
    default_workflow_permissions: string;
    can_approve_pull_request_reviews: boolean;
  };
  fork_pr_contributor_approval?: { approval_policy: string };
  artifact_and_log_retention?: { days: number };
  check_runs?: { check_runs: { name: string }[] };
  pulls?: { head: { sha: string } }[];
  commit_check_runs?: Record<string, { check_runs: { name: string }[] }>;
  endpoint_errors?: Record<
    string,
    { status: number; message?: string | undefined }
  >;
  rule_suites?: Record<string, unknown>[];
  rule_suite_details?: Record<string, Record<string, unknown>>;
  rule_suites_status?: number;
  rule_suites_message?: string;
  ignore_writes?: boolean;
};

type FixtureRequestContext = {
  readonly state: FixtureState;
  readonly method: SeamAction;
  readonly clean: string;
  readonly query: string;
  readonly bodyObj: Record<string, unknown>;
  readonly allocateId: () => number;
  readonly onMutate?: (() => void) | undefined;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};

function mergeSecurityAnalysis(
  existing: unknown,
  incoming: unknown,
): Record<string, unknown> {
  return { ...asRecord(existing), ...asRecord(incoming) };
}

function cloneResult(body: unknown, status = 200): SeamResult {
  return { status, body: structuredClone(body) };
}

function fixtureError(status: number, message: string): SeamResult {
  return { status, body: { message }, message };
}

function applyFixtureWrite(
  state: FixtureState,
  onMutate: (() => void) | undefined,
  write: () => void,
): void {
  if (state.ignore_writes === true) return;
  write();
  onMutate?.();
}

function handleRepositoryEndpoint(
  state: FixtureState,
  method: SeamAction,
  bodyObj: Record<string, unknown>,
  onMutate?: () => void,
): SeamResult | undefined {
  if (method === "GET") return cloneResult(state.repository);
  if (method !== "PATCH") return undefined;
  applyFixtureWrite(state, onMutate, () => {
    for (const [key, value] of Object.entries(bodyObj)) {
      state.repository[key] =
        key === "security_and_analysis"
          ? mergeSecurityAnalysis(state.repository[key], value)
          : value;
    }
  });
  return cloneResult(state.repository);
}

function handleVulnerabilityAlertsEndpoint(
  state: FixtureState,
  method: SeamAction,
  onMutate?: () => void,
): SeamResult | undefined {
  if (method === "GET") {
    return state.vulnerability_alerts?.enabled === true
      ? { status: 204, body: null }
      : fixtureError(
          404,
          "Vulnerability alerts are disabled for this repository.",
        );
  }
  if (method !== "PUT" && method !== "DELETE") return undefined;
  applyFixtureWrite(state, onMutate, () => {
    state.vulnerability_alerts = { enabled: method === "PUT" };
  });
  return { status: 204, body: null };
}

function automatedSecurityFixesBlocked(
  state: FixtureState,
  key: "automated_security_fixes" | "private_vulnerability_reporting",
  method: SeamAction,
): boolean {
  if (state.ignore_writes === true) return false;
  if (key !== "automated_security_fixes" || method !== "PUT") return false;
  return state.vulnerability_alerts?.enabled !== true;
}

function handleToggleEndpoint(
  state: FixtureState,
  key: "automated_security_fixes" | "private_vulnerability_reporting",
  method: SeamAction,
  onMutate?: () => void,
): SeamResult | undefined {
  if (method === "GET") return cloneResult(state[key] ?? { enabled: false });
  if (method !== "PUT" && method !== "DELETE") return undefined;
  if (automatedSecurityFixesBlocked(state, key, method)) {
    return fixtureError(
      422,
      "Vulnerability alerts must be enabled to configure automated security fixes.",
    );
  }
  applyFixtureWrite(state, onMutate, () => {
    state[key] = { enabled: method === "PUT" };
  });
  return { status: 204, body: null };
}

function handleGetPutEndpoint(
  state: FixtureState,
  method: SeamAction,
  current: unknown,
  write: () => void,
  onMutate?: () => void,
): SeamResult | undefined {
  if (method === "GET") return cloneResult(current);
  if (method !== "PUT") return undefined;
  applyFixtureWrite(state, onMutate, write);
  return { status: 204, body: null };
}

function handleActionsEndpoint(
  state: FixtureState,
  clean: string,
  method: SeamAction,
  bodyObj: Record<string, unknown>,
  onMutate?: () => void,
): SeamResult | undefined {
  const getPut = (current: unknown, write: () => void) =>
    handleGetPutEndpoint(state, method, current, write, onMutate);
  if (clean.endsWith("/actions/permissions/workflow"))
    return getPut(
      state.workflow_permissions ?? {
        default_workflow_permissions: "read",
        can_approve_pull_request_reviews: false,
      },
      () => {
        state.workflow_permissions = {
          default_workflow_permissions: readText(
            bodyObj["default_workflow_permissions"],
            "read",
          ),
          can_approve_pull_request_reviews: Boolean(
            bodyObj["can_approve_pull_request_reviews"],
          ),
        };
      },
    );
  if (clean.endsWith("/actions/permissions/fork-pr-contributor-approval"))
    return getPut(
      state.fork_pr_contributor_approval ?? {
        approval_policy: "first_time_contributors",
      },
      () => {
        state.fork_pr_contributor_approval = {
          approval_policy: readText(
            bodyObj["approval_policy"],
            "all_external_contributors",
          ),
        };
      },
    );
  if (clean.endsWith("/actions/permissions/artifact-and-log-retention"))
    return getPut(state.artifact_and_log_retention ?? { days: 90 }, () => {
      state.artifact_and_log_retention = {
        days: Number(bodyObj["days"] ?? 30),
      };
    });
  return undefined;
}

function handleRuleSuitesList(state: FixtureState): SeamResult {
  const failed = state.rule_suites_status;
  return failed !== undefined && failed >= 400
    ? fixtureError(failed, state.rule_suites_message ?? "Forbidden")
    : cloneResult(state.rule_suites ?? []);
}

function handleRuleSuiteDetail(
  state: FixtureState,
  suiteId: string,
): SeamResult {
  const detail = state.rule_suite_details?.[suiteId];
  return detail === undefined
    ? fixtureError(404, "Not Found")
    : cloneResult(detail);
}

function handleRuleSuitesEndpoint(
  state: FixtureState,
  clean: string,
  method: SeamAction,
): SeamResult | undefined {
  if (clean.endsWith("/rulesets/rule-suites"))
    return handleRuleSuitesList(state);
  const suiteId = /\/rulesets\/rule-suites\/(\d+)$/.exec(clean)?.[1];
  if (suiteId === undefined || method !== "GET") return undefined;
  return handleRuleSuiteDetail(state, suiteId);
}

function listRulesetSummaries(state: FixtureState, query: string): SeamResult {
  const summaries = (state.rulesets ?? []).map((ruleset) => ({
    id: ruleset["id"],
    name: ruleset["name"],
    target: ruleset["target"],
    source_type: ruleset["source_type"] ?? "Repository",
    enforcement: ruleset["enforcement"],
  }));
  const params = new URLSearchParams(query);
  const perPage = Number(params.get("per_page"));
  const page = Number(params.get("page"));
  if (
    Number.isSafeInteger(perPage) &&
    perPage > 0 &&
    Number.isSafeInteger(page) &&
    page > 0
  ) {
    const start = (page - 1) * perPage;
    return { status: 200, body: summaries.slice(start, start + perPage) };
  }
  return { status: 200, body: summaries };
}

function handleRulesetsCollection(
  state: FixtureState,
  method: SeamAction,
  query: string,
  bodyObj: Record<string, unknown>,
  allocateId: () => number,
  onMutate?: () => void,
): SeamResult | undefined {
  const failedStatus = state.rulesets_status;
  if (failedStatus !== undefined && failedStatus >= 400)
    return fixtureError(failedStatus, state.rulesets_message ?? "Forbidden");
  if (method === "GET") return listRulesetSummaries(state, query);
  if (method !== "POST") return undefined;
  const created = { id: allocateId(), source_type: "Repository", ...bodyObj };
  applyFixtureWrite(state, onMutate, () => {
    state.rulesets = [...(state.rulesets ?? []), created];
  });
  return cloneResult(created, 201);
}

function handleRulesetItem(
  state: FixtureState,
  targetId: number,
  method: SeamAction,
  bodyObj: Record<string, unknown>,
  onMutate?: () => void,
): SeamResult | undefined {
  const list = state.rulesets ?? [];
  const index = list.findIndex((item) => Number(item["id"]) === targetId);
  if (index < 0) return fixtureError(404, "Not Found");
  if (method === "GET") return cloneResult(list[index]);
  if (method !== "PUT") return undefined;
  const updated = { id: targetId, source_type: "Repository", ...bodyObj };
  applyFixtureWrite(state, onMutate, () => {
    list[index] = updated;
  });
  return cloneResult(updated);
}

function matchEndpointError(
  state: FixtureState,
  clean: string,
): SeamResult | undefined {
  if (state.endpoint_errors === undefined) return undefined;
  for (const [pattern, failure] of Object.entries(state.endpoint_errors)) {
    if (clean === pattern || clean.endsWith(pattern)) {
      return fixtureError(
        failure.status,
        failure.message ?? `HTTP ${String(failure.status)}`,
      );
    }
  }
  return undefined;
}

function handleCheckRunsEndpoint(
  state: FixtureState,
  clean: string,
): SeamResult {
  const ref = /\/commits\/([^/]+)\/check-runs$/.exec(clean)?.[1];
  if (
    ref !== undefined &&
    state.commit_check_runs !== undefined &&
    Object.hasOwn(state.commit_check_runs, ref)
  ) {
    return cloneResult(state.commit_check_runs[ref]);
  }
  const defaultBranch = readText(state.repository["default_branch"], "main");
  if (ref === defaultBranch || state.commit_check_runs === undefined) {
    return cloneResult(state.check_runs ?? { check_runs: [] });
  }
  return { status: 200, body: { check_runs: [] } };
}

type FixtureRoute = {
  readonly matches: (context: FixtureRequestContext) => boolean;
  readonly handle: (context: FixtureRequestContext) => SeamResult | undefined;
};

const fixtureRoutes: readonly FixtureRoute[] = [
  {
    matches: ({ clean }) => /^\/repos\/[^/]+\/[^/]+$/.test(clean),
    handle: ({ state, method, bodyObj, onMutate }) =>
      handleRepositoryEndpoint(state, method, bodyObj, onMutate),
  },
  {
    matches: ({ clean }) => clean.endsWith("/vulnerability-alerts"),
    handle: ({ state, method, onMutate }) =>
      handleVulnerabilityAlertsEndpoint(state, method, onMutate),
  },
  {
    matches: ({ clean }) => clean.endsWith("/automated-security-fixes"),
    handle: ({ state, method, onMutate }) =>
      handleToggleEndpoint(state, "automated_security_fixes", method, onMutate),
  },
  {
    matches: ({ clean }) => clean.endsWith("/private-vulnerability-reporting"),
    handle: ({ state, method, onMutate }) =>
      handleToggleEndpoint(
        state,
        "private_vulnerability_reporting",
        method,
        onMutate,
      ),
  },
  {
    matches: ({ clean }) => clean.includes("/actions/permissions/"),
    handle: ({ state, clean, method, bodyObj, onMutate }) =>
      handleActionsEndpoint(state, clean, method, bodyObj, onMutate),
  },
  {
    matches: ({ clean, method }) =>
      clean.endsWith("/pulls") && method === "GET",
    handle: ({ state }) => ({
      status: 200,
      body: structuredClone(state.pulls ?? []),
    }),
  },
  {
    matches: ({ clean, method }) =>
      /\/commits\/[^/]+\/check-runs$/.test(clean) && method === "GET",
    handle: ({ state, clean }) => handleCheckRunsEndpoint(state, clean),
  },
  {
    matches: ({ clean }) => clean.includes("/rulesets/rule-suites"),
    handle: ({ state, clean, method }) =>
      handleRuleSuitesEndpoint(state, clean, method),
  },
  {
    matches: ({ clean }) => clean.endsWith("/rulesets"),
    handle: ({ state, method, query, bodyObj, allocateId, onMutate }) =>
      handleRulesetsCollection(
        state,
        method,
        query,
        bodyObj,
        allocateId,
        onMutate,
      ),
  },
  {
    matches: ({ clean }) => /\/rulesets\/(\d+)$/.test(clean),
    handle: ({ state, clean, method, bodyObj, onMutate }) => {
      const rulesetId = /\/rulesets\/(\d+)$/.exec(clean)?.[1];
      return rulesetId === undefined
        ? undefined
        : handleRulesetItem(
            state,
            Number(rulesetId),
            method,
            bodyObj,
            onMutate,
          );
    },
  },
];

function dispatchFixtureRequest(
  context: FixtureRequestContext,
): SeamResult | undefined {
  const forcedError = matchEndpointError(context.state, context.clean);
  if (forcedError !== undefined) return forcedError;
  const route = fixtureRoutes.find((candidate) => candidate.matches(context));
  return route?.handle(context);
}

export function createFixtureSeam(
  state: FixtureState,
  onMutate?: () => void,
): SettingsSeam {
  let nextRulesetId = 90_000;
  const allocateId = () => {
    nextRulesetId += 1;
    return nextRulesetId;
  };
  return {
    request: async (method, endpoint, payload) => {
      await Promise.resolve();
      const [clean = endpoint, query = ""] = endpoint.split("?");
      const bodyObj = asRecord(payload);
      return (
        dispatchFixtureRequest({
          state,
          method,
          clean,
          query,
          bodyObj,
          allocateId,
          onMutate,
        }) ??
        fixtureError(404, `Unhandled fixture endpoint: ${method} ${endpoint}`)
      );
    },
  };
}
