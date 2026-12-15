import type {
  RepositoryTarget,
  SeamResult,
  SettingsSeam,
} from "./github-seam.ts";
import { readRulesetByName, readRuleSuites } from "./ruleset-read.ts";
import {
  ownField,
  type SettingsDefinition,
  unknownList,
  type WorkflowPermission,
} from "./settings-definition.ts";
import {
  type LiveRepositoryState,
  readRepositoryFields,
} from "./settings-drift.ts";
import {
  commandSeamRefusal,
  refusal,
  repoBase,
  repoLabel,
  requestFailedRefusal,
  type SettingsRefusal,
  type SettingsRefusalKind,
  unreadableFieldsRefusal,
} from "./settings-refusal.ts";

export {
  readRuleSuites,
  repoBase,
  type SettingsRefusal,
  type SettingsRefusalKind,
};

function checkRunNames(res: SeamResult): readonly string[] | undefined {
  const runs = res.status === 200 ? ownField(res.body, "check_runs") : null;
  return Array.isArray(runs)
    ? runs
        .map((run) => ownField(run, "name"))
        .filter((name): name is string => typeof name === "string")
    : undefined;
}

type PullRequestShasResult =
  | { readonly ok: true; readonly shas: readonly string[] }
  | { readonly ok: false; readonly field: "pulls" | "pulls.head.sha" };

function readPullRequestSha(pull: unknown): string | undefined {
  const head = ownField(pull, "head");
  const sha = ownField(head, "sha");
  return typeof sha === "string" && sha.trim() !== "" ? sha : undefined;
}

function recentPullRequestShas(res: SeamResult): PullRequestShasResult {
  if (res.status !== 200 || !Array.isArray(res.body))
    return { ok: false, field: "pulls" };
  const shas: string[] = [];
  for (const pull of unknownList(res.body)) {
    const sha = readPullRequestSha(pull);
    if (sha === undefined) return { ok: false, field: "pulls.head.sha" };
    if (shas.length < 3 && !shas.includes(sha)) shas.push(sha);
  }
  return { ok: true, shas };
}

async function readRecentChecks(
  seam: SettingsSeam,
  base: string,
  defaultBranch: string,
  unreadable: string[],
): Promise<readonly string[]> {
  const [branchRuns, pullsResponse] = await Promise.all([
    seam.request("GET", `${base}/commits/${defaultBranch}/check-runs`),
    seam.request(
      "GET",
      `${base}/pulls?state=all&sort=updated&direction=desc&per_page=5`,
    ),
  ]);
  const names = new Set<string>();
  const addRuns = (res: SeamResult) => {
    const found = checkRunNames(res);
    if (found === undefined) {
      if (!unreadable.includes("check_runs")) unreadable.push("check_runs");
    } else for (const name of found) names.add(name);
  };
  addRuns(branchRuns);
  const pullShas = recentPullRequestShas(pullsResponse);
  if (!pullShas.ok) {
    unreadable.push(pullShas.field);
    return [...names];
  }
  for (const response of await Promise.all(
    pullShas.shas.map((sha) =>
      seam.request("GET", `${base}/commits/${sha}/check-runs`),
    ),
  ))
    addRuns(response);
  return [...names];
}

async function readSecondarySettings(options: {
  readonly seam: SettingsSeam;
  readonly slug: RepositoryTarget;
  readonly base: string;
  readonly defaultBranch: string;
  readonly admin: boolean;
}) {
  const { seam, slug, base, defaultBranch, admin } = options;
  const get = (path: string) => seam.request("GET", `${base}${path}`);
  const [vulnAlerts, autoFixes, pvr, workflowPerms, forkApproval, retention] =
    await Promise.all([
      get("/vulnerability-alerts"),
      get("/automated-security-fixes"),
      get("/private-vulnerability-reporting"),
      get("/actions/permissions/workflow"),
      get("/actions/permissions/fork-pr-contributor-approval"),
      get("/actions/permissions/artifact-and-log-retention"),
    ]);

  if (autoFixes.status === 404 && !admin) {
    const repo = repoLabel(slug);
    return refusal(
      "unreadable-field",
      `Cannot read security.automated_security_fixes from GET ${base}/automated-security-fixes on ${repo}: HTTP 404 without permissions.admin cannot be distinguished from disabled.`,
      `sign in as an account with admin on ${repo}, then rerun bun run repo-settings.`,
    );
  }

  const unreadable: string[] = [];
  const read = <T>(
    response: SeamResult,
    key: string,
    fieldName: string,
    fallback: T,
    check: (value: unknown) => value is T,
  ): T => {
    if (response.status === 200) {
      const value = ownField(response.body, key);
      if (check(value)) return value;
    }
    unreadable.push(fieldName);
    return fallback;
  };
  const readBool = (res: SeamResult, key: string, fieldName: string) =>
    read(
      res,
      key,
      fieldName,
      false,
      (v): v is boolean => typeof v === "boolean",
    );
  const security: LiveRepositoryState["security"] = {
    vulnerability_alerts:
      vulnAlerts.status === 204 || vulnAlerts.status === 200
        ? true
        : vulnAlerts.status === 404
          ? false
          : (unreadable.push("security.vulnerability_alerts"), false),
    automated_security_fixes:
      autoFixes.status === 404
        ? false
        : readBool(autoFixes, "enabled", "security.automated_security_fixes"),
    private_vulnerability_reporting: readBool(
      pvr,
      "enabled",
      "security.private_vulnerability_reporting",
    ),
  };
  const actions: LiveRepositoryState["actions"] = {
    default_workflow_permissions: read(
      workflowPerms,
      "default_workflow_permissions",
      "actions.default_workflow_permissions",
      "read",
      (v): v is WorkflowPermission => v === "read" || v === "write",
    ),
    can_approve_pull_request_reviews: readBool(
      workflowPerms,
      "can_approve_pull_request_reviews",
      "actions.can_approve_pull_request_reviews",
    ),
    fork_pr_contributor_approval: read(
      forkApproval,
      "approval_policy",
      "actions.fork_pr_contributor_approval",
      "",
      (v): v is string => typeof v === "string" && v.trim() !== "",
    ),
    artifact_and_log_retention_days: read(
      retention,
      "days",
      "actions.artifact_and_log_retention_days",
      0,
      (v): v is number =>
        typeof v === "number" && Number.isSafeInteger(v) && v >= 0,
    ),
  };
  const recentChecks = await readRecentChecks(
    seam,
    base,
    defaultBranch,
    unreadable,
  );
  return unreadable.length > 0
    ? unreadableFieldsRefusal(slug, unreadable)
    : { ok: true as const, security, actions, recentChecks };
}

export async function readLiveSettings(
  seam: SettingsSeam,
  slug: RepositoryTarget,
  definition: SettingsDefinition,
): Promise<
  { readonly ok: true; readonly live: LiveRepositoryState } | SettingsRefusal
> {
  const base = repoBase(slug);
  const repoResponse = await seam.request("GET", base);
  if (repoResponse.status !== 200)
    return (
      commandSeamRefusal(slug, repoResponse) ??
      requestFailedRefusal(
        `GET ${base}`,
        repoResponse,
        `check repository access for ${repoLabel(slug)} and rerun bun run repo-settings.`,
      )
    );

  const extracted = readRepositoryFields(repoResponse.body);
  if (!extracted.ok)
    return unreadableFieldsRefusal(slug, extracted.unreadableFields);

  const defaultBranchRaw = ownField(repoResponse.body, "default_branch");
  if (typeof defaultBranchRaw !== "string" || defaultBranchRaw.trim() === "")
    return unreadableFieldsRefusal(slug, ["default_branch"]);

  const adminRaw = ownField(
    ownField(repoResponse.body, "permissions"),
    "admin",
  );
  if (typeof adminRaw !== "boolean")
    return unreadableFieldsRefusal(slug, ["permissions.admin"]);
  const admin = adminRaw;
  const privateRaw = ownField(repoResponse.body, "private");
  if (typeof privateRaw !== "boolean")
    return unreadableFieldsRefusal(slug, ["private"]);
  const isPrivate = privateRaw;
  const defaultBranch = defaultBranchRaw;

  const ruleset = await readRulesetByName(seam, slug, definition, isPrivate);
  if (!ruleset.ok) return ruleset;

  const secondary = await readSecondarySettings({
    seam,
    slug,
    base,
    defaultBranch,
    admin,
  });
  if (!secondary.ok) return secondary;
  return {
    ok: true,
    live: {
      defaultBranch,
      isPrivate,
      admin,
      repository: extracted.fields,
      security: secondary.security,
      actions: secondary.actions,
      recentChecks: secondary.recentChecks,
      matchedRulesetId: ruleset.matchedRulesetId,
      liveRuleset: ruleset.liveRuleset,
      candidateRulesets: ruleset.candidateRulesets,
    },
  };
}
