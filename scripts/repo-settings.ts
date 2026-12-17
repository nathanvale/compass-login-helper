import { resolve } from "node:path";
import { fileFixtureSeam } from "./repository-settings/fixture-file-seam.ts";
import {
  commandSeam,
  type RepositoryTarget,
  resolveRepositoryTarget,
  type SettingsSeam,
} from "./repository-settings/github-seam.ts";
import {
  applySettingsPlan,
  readRuleSuites,
  planRepositorySettings,
  type SettingsRefusal,
  verifySettingsReadBack,
} from "./repository-settings/settings-apply.ts";
import {
  formatDriftLine,
  type SettingsPlan,
} from "./repository-settings/settings-drift.ts";
import {
  formatRepairTargetFlags,
  formatRepairCommand,
  type RepairTargetFlags,
} from "./repository-settings/settings-refusal.ts";
import { runEntry } from "./refusal-entry.ts";

const generatedApplyCommand = "bun run repo-settings --apply";
const defaultApplyCommand = "bun run repo-settings apply";

export type ApplyOutcome =
  | {
      readonly ok: true;
      readonly applied: number;
      readonly plan: SettingsPlan;
      readonly slug: RepositoryTarget;
    }
  | SettingsRefusal;

export async function applyRepositorySettings(
  root: string,
  seam: SettingsSeam,
  slug: RepositoryTarget,
  applyCommand = defaultApplyCommand,
): Promise<ApplyOutcome> {
  const planned = await planRepositorySettings(root, seam, slug);
  if (!planned.ok) return planned;
  const { plan } = planned;

  if (!plan.admin) {
    return {
      ok: false,
      kind: "not-admin",
      message: `Account lacks admin permission on ${slug.repositoryOwner}/${slug.name}; no settings were changed.`,
      repair: `sign in as an account with admin on ${slug.repositoryOwner}/${slug.name}, then rerun ${applyCommand}.`,
    };
  }

  let writeError: SettingsRefusal | undefined;
  if (plan.differences.length > 0) {
    writeError = await applySettingsPlan(
      seam,
      slug,
      planned.definition,
      plan,
      applyCommand,
    );
  }

  const readBack = await verifySettingsReadBack(
    seam,
    slug,
    planned.definition,
    planned.checkContexts,
  );
  if (writeError !== undefined) {
    if (!readBack.ok) {
      return {
        ...writeError,
        message: `${writeError.message} Read-back also failed: ${readBack.message}`,
      };
    }
    if (readBack.plan.differences.length > 0) {
      const remainingText = readBack.plan.differences
        .map(formatDriftLine)
        .join("; ");
      return {
        ...writeError,
        message: `${writeError.message} Read-back found ${String(readBack.plan.differences.length)} remaining difference(s): ${remainingText}.`,
        remaining: readBack.plan.differences,
      };
    }
    return writeError;
  }
  if (!readBack.ok) return readBack;
  if (readBack.plan.differences.length > 0) {
    const remainingText = readBack.plan.differences
      .map(formatDriftLine)
      .join("; ");
    return {
      ok: false,
      kind: "readback-mismatch",
      message: `Settings read-back after apply still found ${String(readBack.plan.differences.length)} difference(s): ${remainingText}.`,
      repair:
        "inspect the repository settings on GitHub to see why the write did not stick, then rerun bun run repo-settings --plan.",
      remaining: readBack.plan.differences,
    };
  }

  return {
    ok: true,
    applied: plan.differences.length,
    plan: readBack.plan,
    slug,
  };
}
const usage =
  "Usage: bun run repo-settings [--plan | --apply | --explain] [--repo owner/name] [--root path] [--fixtures path] [--json]";

function requireOptionValue(
  args: readonly string[],
  index: number,
  flag: string,
): string | undefined {
  const next = args[index];
  if (next === undefined || next.trim() === "" || next.startsWith("-")) {
    process.stderr.write(
      `Missing value for ${flag}. Repair: pass a value after ${flag}. ${usage}\n`,
    );
    return undefined;
  }
  return next;
}

function parseArguments(args: readonly string[]) {
  let explicitMode: "plan" | "apply" | "explain" | undefined;
  let explicitModeFlag: string | undefined;
  let repo: string | undefined;
  let root = resolve(import.meta.dir, "..");
  let rootArg: string | undefined;
  let fixtures: string | undefined;
  let fixturesArg: string | undefined;
  let json = false;
  let help = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--plan" || arg === "--apply" || arg === "--explain") {
      if (explicitMode !== undefined) {
        process.stderr.write(
          `Conflicting mode flags: ${String(explicitModeFlag)} and ${arg} cannot be combined. Repair: pass at most one of --plan, --apply, or --explain. ${usage}\n`,
        );
        return undefined;
      }
      explicitMode =
        arg === "--apply" ? "apply" : arg === "--explain" ? "explain" : "plan";
      explicitModeFlag = arg;
    } else if (arg === "--json") json = true;
    else if (arg === "--repo") {
      index += 1;
      const next = requireOptionValue(args, index, "--repo");
      if (next === undefined) return undefined;
      repo = next;
    } else if (arg === "--root") {
      index += 1;
      const next = requireOptionValue(args, index, "--root");
      if (next === undefined) return undefined;
      rootArg = next;
      root = resolve(next);
    } else if (arg === "--fixtures") {
      index += 1;
      const next = requireOptionValue(args, index, "--fixtures");
      if (next === undefined) return undefined;
      fixturesArg = next;
      fixtures = resolve(next);
    } else {
      process.stderr.write(`Unknown option ${String(arg)}. ${usage}\n`);
      return undefined;
    }
  }
  const repairFlags: RepairTargetFlags = {
    repo,
    root: rootArg,
    fixtures: fixturesArg,
  };
  return {
    mode: explicitMode ?? "plan",
    repo,
    root,
    fixtures,
    repairFlags,
    json,
    help,
  };
}

export async function runRepositorySettings(
  args: readonly string[] = process.argv.slice(2),
  seamOverride?: ReturnType<typeof commandSeam>,
  writeStderr: (text: string) => void = (text) => {
    process.stderr.write(text);
  },
): Promise<number> {
  const parsed = parseArguments(args);
  if (parsed === undefined) return 2;
  if (parsed.help) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }

  const slug = resolveRepositoryTarget(parsed.root, parsed.repo);
  if (slug === undefined) {
    writeStderr(
      "Cannot determine GitHub repository owner/name. Repair: pass --repo owner/name or configure a GitHub origin remote.\n",
    );
    return 3;
  }

  let seam: ReturnType<typeof commandSeam>;
  if (seamOverride !== undefined) {
    seam = seamOverride;
  } else if (parsed.fixtures !== undefined) {
    try {
      seam = fileFixtureSeam(parsed.fixtures);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      writeStderr(
        `Cannot load fixtures from ${parsed.fixtures}: ${detail}. Repair: pass a readable JSON file to --fixtures.\n`,
      );
      return 3;
    }
  } else {
    seam = commandSeam(parsed.root);
  }

  if (parsed.mode === "explain") {
    const explained = await readRuleSuites(seam, slug);
    if (!explained.ok) {
      const repair = formatRepairTargetFlags(
        explained.repair,
        parsed.repairFlags,
      );
      writeStderr(`${explained.message} Repair: ${repair}\n`);
      return 3;
    }
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(explained, null, 2)}\n`);
      return 0;
    }
    for (const suite of explained.suites) {
      for (const evaluation of suite.evaluations) {
        process.stdout.write(
          `suite ${String(suite.id)} ref=${suite.ref} ruleset=${evaluation.rulesetName} rule=${evaluation.ruleType} result=${evaluation.result}\n`,
        );
      }
    }
    return 0;
  }

  if (parsed.mode === "apply") {
    const applyCommand = formatRepairCommand(
      generatedApplyCommand,
      parsed.repairFlags,
    );
    const applied = await applyRepositorySettings(
      parsed.root,
      seam,
      slug,
      applyCommand,
    );
    if (!applied.ok) {
      const repair = formatRepairTargetFlags(
        applied.repair,
        parsed.repairFlags,
      );
      writeStderr(`${applied.message} Repair: ${repair}\n`);
      return 3;
    }
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(applied, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(
      `Applied ${String(applied.applied)} setting change(s) to ${slug.repositoryOwner}/${slug.name}.\n`,
    );
    return 0;
  }

  const planned = await planRepositorySettings(parsed.root, seam, slug);
  if (!planned.ok) {
    const repair = formatRepairTargetFlags(planned.repair, parsed.repairFlags);
    writeStderr(`${planned.message} Repair: ${repair}\n`);
    return 3;
  }
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(planned, null, 2)}\n`);
    return planned.plan.differences.length === 0 ? 0 : 1;
  }
  for (const diff of planned.plan.differences) {
    process.stdout.write(`${formatDriftLine(diff)}\n`);
  }
  for (const warning of planned.plan.warnings) {
    process.stdout.write(`WARN: ${warning}\n`);
  }
  for (const item of planned.plan.manualChecklist) {
    process.stdout.write(`Manual checklist: ${item}\n`);
  }
  return planned.plan.differences.length === 0 ? 0 : 1;
}

if (import.meta.main)
  await runEntry(
    {
      check: "repo-settings",
      repair:
        "run bun run repo-settings again from the repository root; if the GitHub CLI failed, run gh auth status and repair what it names first.",
    },
    () => runRepositorySettings(),
  );
