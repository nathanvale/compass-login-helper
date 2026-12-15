import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkedLockPlatforms,
  compareVersions,
  LOCK_COMMAND,
  type LockCheckEntry,
} from "./mise-adapter.ts";

export type ToolchainDiagnosticId =
  | "D1"
  | "D2"
  | "D3"
  | "D4"
  | "D5"
  | "D6"
  | "D7"
  | "D8"
  | "D9"
  | "D10"
  | "D11"
  | "D12"
  | "D15"
  | "D21"
  | "D22"
  | "D23"
  | "D24"
  | "D25"
  | "D26";

export type ToolchainSeverity = "FAIL" | "WARN";

export type ToolchainDiagnostic = {
  readonly id: ToolchainDiagnosticId;
  readonly severity: ToolchainSeverity;
  readonly check: string;
  readonly summary: string;
  readonly repair: string;
};

export const TOOLCHAIN_DIAGNOSTICS = {
  D1: {
    id: "D1",
    severity: "WARN",
    check: "mise",
    summary: "mise is not installed",
    repair: "install mise, then run mise install --locked.",
  },
  D2: {
    id: "D2",
    severity: "WARN",
    check: "mise",
    summary: "mise is older than min_version",
    repair: "run mise self-update or upgrade mise with your package manager.",
  },
  D3: {
    id: "D3",
    severity: "WARN",
    check: "bun",
    summary: "active Bun is outside mise",
    repair:
      "run commands as mise exec -- <command>, or put mise shims ahead of other Bun installs on PATH.",
  },
  D4: {
    id: "D4",
    severity: "FAIL",
    check: "bun",
    summary: "active Bun is below the Support floor",
    repair: "run mise install --locked.",
  },
  D5: {
    id: "D5",
    severity: "WARN",
    check: "bun",
    summary: "active Bun differs from the mise.toml Toolchain pin",
    repair:
      "run commands as mise exec -- <command> to use the pinned Bun, or keep testing above the pin.",
  },
  D6: {
    id: "D6",
    severity: "FAIL",
    check: "bun",
    summary:
      "devEngines.packageManager.version Support floor is missing, not >=, or above the mise.toml pin",
    repair:
      'set devEngines.packageManager in package.json to { "name": "bun", "version": ">=<floor>", "onFail": "error" } at or below the mise.toml bun pin.',
  },
  D7: {
    id: "D7",
    severity: "FAIL",
    check: "mise-lock",
    summary: "mise.lock is missing",
    repair: `run ${LOCK_COMMAND}.`,
  },
  D8: {
    id: "D8",
    severity: "FAIL",
    check: "mise-lock",
    summary: "mise.lock Bun version differs from mise.toml",
    repair: `run ${LOCK_COMMAND}.`,
  },
  D9: {
    id: "D9",
    severity: "FAIL",
    check: "mise-lock",
    summary: "mise.lock lacks a required platform or checksum",
    repair: `run ${LOCK_COMMAND}.`,
  },
  D10: {
    id: "D10",
    severity: "FAIL",
    check: "mise-config",
    summary: "mise config holds a key or template that needs trust",
    repair: "move it to mise.local.toml or run mise trust.",
  },
  D11: {
    id: "D11",
    severity: "FAIL",
    check: "toolchain-drift",
    summary:
      "a Bun version appears outside mise.toml, mise.lock, the Support floor, and the fixture list",
    repair:
      "remove the hardcoded Bun version or read it from mise.toml instead.",
  },
  D12: {
    id: "D12",
    severity: "FAIL",
    check: "workflow",
    summary:
      "workflow uses setup-bun, names a Bun version, or misconfigures jdx/mise-action",
    repair:
      "use jdx/mise-action@v5 with version equal to min_version and cache: false.",
  },
  D15: {
    id: "D15",
    severity: "FAIL",
    check: "workflow",
    summary: "jdx/mise-action step lacks its D15 failure reporting step",
    repair: `add an id on jdx/mise-action@v5 and a failure step printing D15 and ${LOCK_COMMAND}.`,
  },
  D21: {
    id: "D21",
    severity: "FAIL",
    check: "mise-config",
    summary:
      "mise.toml holds unexpected keys or tools, or .config/mise.toml declares bun",
    repair: "move the tool to .config/mise.toml, or move bun to mise.toml.",
  },
  D22: {
    id: "D22",
    severity: "FAIL",
    check: "mise-config",
    summary: "mise.toml bun pin is not an exact x.y.z version",
    repair: 'write an exact version such as "1.4.5" in mise.toml.',
  },
  D23: {
    id: "D23",
    severity: "FAIL",
    check: "mise-config",
    summary: "mise config is not valid TOML",
    repair: "fix the TOML syntax in the named file.",
  },
  D24: {
    id: "D24",
    severity: "FAIL",
    check: "mise",
    summary: "mise --version output cannot be read as a version",
    repair: "reinstall mise.",
  },
  D25: {
    id: "D25",
    severity: "FAIL",
    check: "mise",
    summary: "a mise command timed out",
    repair: "rerun; check the network for install and lock.",
  },
  D26: {
    id: "D26",
    severity: "FAIL",
    check: "bunfig",
    summary: "a bunfig.toml lets Bun read an env file from the working folder",
    repair:
      "write env = false as the first line of the named bunfig.toml, above every [section]; a command that needs an env file passes --env-file.",
  },
} as const satisfies Record<ToolchainDiagnosticId, ToolchainDiagnostic>;

export type ToolchainFinding = {
  readonly id: ToolchainDiagnosticId;
  readonly severity: ToolchainSeverity;
  readonly check: string;
  readonly detail: string;
};

export const EXACT_VERSION =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export type BunVersion = string & { readonly __brand: "BunVersion" };
export type BunSupportFloor = string & { readonly __brand: "BunSupportFloor" };

const FLOOR_PREFIX = ">=";
const UPPER_MAJOR_BOUND = /^ <(\d+)\.0\.0$/;

function parseFloorParts(
  value: string,
):
  | { readonly minVersion: BunVersion; readonly upperMajor?: number }
  | undefined {
  if (!value.startsWith(FLOOR_PREFIX)) return undefined;
  const rest = value.slice(FLOOR_PREFIX.length);
  const space = rest.indexOf(" ");
  const minPart = space < 0 ? rest : rest.slice(0, space);
  if (!isBunVersion(minPart)) return undefined;
  if (space < 0) return { minVersion: minPart };
  const bound = UPPER_MAJOR_BOUND.exec(rest.slice(space));
  if (bound === null) return undefined;
  const minMajor = Number(minPart.split(".")[0]);
  const upperMajor = Number(bound[1]);
  if (!Number.isSafeInteger(minMajor) || upperMajor !== minMajor + 1)
    return undefined;
  return { minVersion: minPart, upperMajor };
}

export function isBunVersion(value: string): value is BunVersion {
  return EXACT_VERSION.test(value);
}

export function isBunSupportFloor(value: string): value is BunSupportFloor {
  return parseFloorParts(value) !== undefined;
}

export function supportFloorVersion(supportFloor: BunSupportFloor): BunVersion {
  const parsed = parseFloorParts(supportFloor);
  if (parsed === undefined)
    throw new Error(`Invalid BunSupportFloor: ${supportFloor}`);
  const withoutBuild =
    /^[^+]+/.exec(parsed.minVersion)?.[0] ?? parsed.minVersion;
  if (!isBunVersion(withoutBuild))
    throw new Error(`Invalid BunSupportFloor: ${supportFloor}`);
  return withoutBuild;
}

export function toolchainFinding(
  id: ToolchainDiagnosticId,
  cause: string,
  severityOverride?: ToolchainSeverity,
): ToolchainFinding {
  const spec = TOOLCHAIN_DIAGNOSTICS[id];
  return {
    id,
    severity: severityOverride ?? spec.severity,
    check: spec.check,
    detail: `${id}: ${cause} Repair: ${spec.repair}`,
  };
}

function canonicalBinaryPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function belowFloorFinding(
  activeVersion: string,
  supportFloor: BunSupportFloor,
  pin: BunVersion | undefined,
  minBun: BunVersion,
): ToolchainFinding {
  const target = pin ?? minBun;
  const pinnedNote = pin !== undefined ? `, pinned ${pin}` : "";
  return {
    id: "D4",
    severity: "FAIL",
    check: "bun",
    detail: `D4: found Bun ${activeVersion}, below Support floor ${supportFloor}${pinnedNote}. Repair: run mise install --locked. Then run each command as mise exec bun@${target} -- <command>. If mise reports bun@${target} missing, run mise install --locked first. In a hosted check, pin bun = "${target}" in mise.toml so mise install --locked installs it.`,
  };
}

export type BunFloorJudgeInput = {
  readonly floorResult: ReadBunSupportFloorResult;
  readonly pin: BunVersion | undefined;
  readonly activeVersion: string;
  readonly activePath?: string | undefined;
  readonly miseBunPath?: string | undefined;
};

export function judgeBunSupportFloor(
  input: BunFloorJudgeInput,
): readonly ToolchainFinding[] {
  const { floorResult, pin, activeVersion, activePath, miseBunPath } = input;
  if (!floorResult.ok) return [toolchainFinding("D6", floorResult.detail)];
  if (pin !== undefined && compareVersions(floorResult.minBun, pin) > 0)
    return [
      toolchainFinding(
        "D6",
        `package.json devEngines.packageManager.version (${floorResult.supportFloor}) is above the mise.toml bun pin (${pin}).`,
      ),
    ];
  if (
    !isBunVersion(activeVersion) ||
    compareVersions(activeVersion, floorResult.minBun) < 0
  )
    return [
      belowFloorFinding(
        activeVersion,
        floorResult.supportFloor,
        pin,
        floorResult.minBun,
      ),
    ];

  const findings: ToolchainFinding[] = [];
  if (pin !== undefined) {
    const order = compareVersions(activeVersion, pin);
    if (order > 0)
      findings.push(
        toolchainFinding(
          "D5",
          `found Bun ${activeVersion}, above pinned Bun ${pin} (Support floor ${floorResult.supportFloor}).`,
        ),
      );
    else if (order < 0)
      findings.push(
        toolchainFinding(
          "D5",
          `found Bun ${activeVersion}, below pinned Bun ${pin} but within Support floor ${floorResult.supportFloor}.`,
        ),
      );
  }
  if (
    activePath !== undefined &&
    activePath !== "" &&
    miseBunPath !== undefined &&
    miseBunPath !== "" &&
    canonicalBinaryPath(activePath) !== canonicalBinaryPath(miseBunPath)
  )
    findings.push(
      toolchainFinding(
        "D3",
        `active Bun at ${activePath} is outside mise (${miseBunPath}).`,
      ),
    );
  return findings;
}

const BUN_LOCKED_URL_QUIRK =
  /^No lockfile URL found for bun@[^ ]+ on platform [^ ]+ \(--locked mode\)$/;

function judgeLockRow(
  platform: string,
  entry: LockCheckEntry | undefined,
  pin: BunVersion,
  hasPlatformUrl: boolean,
): readonly ToolchainFinding[] {
  const missing = `mise.lock is missing platform ${platform} for bun@${pin}.`;
  if (entry === undefined) return [toolchainFinding("D9", missing)];
  if (entry.version !== pin)
    return [
      toolchainFinding(
        "D8",
        `mise.lock locks bun@${entry.version} on ${platform}, and mise.toml pins ${pin}.`,
      ),
    ];
  if (entry.provenance === null || entry.provenance === "none")
    return [
      toolchainFinding(
        "D9",
        hasPlatformUrl
          ? `mise.lock lacks a checksum for bun@${pin} on ${platform}.`
          : missing,
      ),
    ];
  const realProblems = entry.problems.filter(
    (problem) => !(hasPlatformUrl && BUN_LOCKED_URL_QUIRK.test(problem)),
  );
  return realProblems.length > 0
    ? [
        toolchainFinding(
          "D9",
          `mise.lock has a problem for bun@${pin} on ${platform}: ${realProblems[0]}.`,
        ),
      ]
    : [];
}

export function judgeLockEntries(
  entries: readonly LockCheckEntry[],
  pin: BunVersion,
  platformsWithUrl: ReadonlySet<string>,
): readonly ToolchainFinding[] {
  const mismatch = entries.find(
    (entry) =>
      entry.platform === null ||
      entry.problems.some((problem) =>
        problem.includes("is not in the lockfile"),
      ),
  );
  if (mismatch !== undefined)
    return [
      toolchainFinding(
        "D8",
        `mise.lock does not lock bun@${pin} (${mismatch.problems[0] ?? "version mismatch"}).`,
      ),
    ];
  return checkedLockPlatforms(entries).flatMap((platform) =>
    judgeLockRow(
      platform,
      entries.find((item) => item.tool === "bun" && item.platform === platform),
      pin,
      platformsWithUrl.has(platform),
    ),
  );
}

export type ReadBunSupportFloorResult =
  | {
      readonly ok: true;
      readonly supportFloor: BunSupportFloor;
      readonly minBun: BunVersion;
    }
  | {
      readonly ok: false;
      readonly reason: "missing" | "not-range" | "malformed";
      readonly raw?: string | undefined;
      readonly detail: string;
    };

function ownField(value: unknown, key: string): unknown {
  return typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

export function readBunSupportFloor(
  packageJson: unknown,
): ReadBunSupportFloorResult {
  const declared = ownField(
    ownField(packageJson, "devEngines"),
    "packageManager",
  );
  const managers: readonly unknown[] = Array.isArray(declared)
    ? declared
    : [declared];
  const bun = managers.find((manager) => ownField(manager, "name") === "bun");
  const version = ownField(bun, "version");
  const onFail = ownField(bun, "onFail");
  if (typeof version !== "string" || version === "" || onFail !== "error")
    return {
      ok: false,
      reason: "missing",
      detail:
        'package.json has no Bun Support floor in devEngines.packageManager.version (expected name "bun", version ">=<version>", onFail "error").',
    };
  if (!version.startsWith(FLOOR_PREFIX))
    return {
      ok: false,
      reason: "not-range",
      raw: version,
      detail: `package.json devEngines.packageManager.version is ${JSON.stringify(version)}, which must start with ">=" (for example ">=1.4.5").`,
    };
  if (!isBunSupportFloor(version))
    return {
      ok: false,
      reason: "malformed",
      raw: version,
      detail: `package.json devEngines.packageManager.version is ${JSON.stringify(version)}, which is not a valid ">=x.y.z" Support floor.`,
    };
  return {
    ok: true,
    supportFloor: version,
    minBun: supportFloorVersion(version),
  };
}
