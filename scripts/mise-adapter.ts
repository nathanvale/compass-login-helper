import { startChild, streamErrorMessage } from "./process-runner.ts";

export type MiseVersion = string & { readonly __brand: "MiseVersion" };

const LOCK_PLATFORMS = ["linux-x64", "linux-arm64", "macos-arm64"] as const;

const LOCK_PLATFORMS_ARG = LOCK_PLATFORMS.join(",");
export const LOCK_COMMAND =
  "mise lock bun --platform linux-x64,linux-arm64,macos-arm64" as const;
const LOCK_CHECK_ARGS = [
  "lock",
  "--check",
  "--json",
  "bun",
  "--platform",
  LOCK_PLATFORMS_ARG,
] as const;

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;

const MISE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const MISE_VERSION_PREFIX = /^(\d+\.\d+\.\d+)\b/;
const MAX_STDERR_BYTES = 4_096;

export type ProcessEnvironment = Readonly<Record<string, string | undefined>>;

export type LockCheckEntry = {
  readonly tool: string;
  readonly version: string;
  readonly platform: string | null;
  readonly provenance: string | null;
  readonly problems: readonly string[];
};

export type MiseVersionResult =
  | { readonly kind: "ok"; readonly version: MiseVersion }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid-version"; readonly firstLine: string }
  | {
      readonly kind: "timed-out";
      readonly command: string;
      readonly limitMilliseconds: number;
    }
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stderrFirstLine: string;
    };

export type MiseLockCheckResult =
  | { readonly kind: "ok"; readonly entries: readonly LockCheckEntry[] }
  | { readonly kind: "missing" }
  | { readonly kind: "untrusted"; readonly stderrFirstLine: string }
  | {
      readonly kind: "timed-out";
      readonly command: string;
      readonly limitMilliseconds: number;
    }
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stderrFirstLine: string;
    };

export type MisePathResult =
  | { readonly kind: "ok"; readonly path: string }
  | { readonly kind: "missing" }
  | { readonly kind: "untrusted"; readonly stderrFirstLine: string }
  | {
      readonly kind: "timed-out";
      readonly command: string;
      readonly limitMilliseconds: number;
    }
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stderrFirstLine: string;
    };

export type MiseInstallResult =
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | {
      readonly kind: "timed-out";
      readonly command: string;
      readonly limitMilliseconds: number;
    }
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stderrFirstLine: string;
    };

export type MiseLockResult = MiseInstallResult;

export type BunVersionProbeResult =
  | { readonly kind: "ok"; readonly version: string }
  | { readonly kind: "missing" }
  | {
      readonly kind: "timed-out";
      readonly command: string;
      readonly limitMilliseconds: number;
    }
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stderrFirstLine: string;
    };

export type MiseProbeOptions = {
  readonly cwd: string;
  readonly env: ProcessEnvironment;
  readonly timeoutMilliseconds?: number | undefined;
};

export type MiseAdapter = {
  readonly version: (options: MiseProbeOptions) => MiseVersionResult;
  readonly checkLock: (options: MiseProbeOptions) => MiseLockCheckResult;
  readonly whichBun: (options: MiseProbeOptions) => MisePathResult;
  readonly installLocked: (
    options: MiseProbeOptions,
  ) => Promise<MiseInstallResult>;
  readonly lockBun: (options: MiseProbeOptions) => Promise<MiseLockResult>;
  readonly bunVersionAt: (
    bunPath: string,
    options: MiseProbeOptions,
  ) => BunVersionProbeResult;
};

export function isMiseVersion(value: string): value is MiseVersion {
  return MISE_VERSION_PATTERN.test(value);
}

export function compareVersions(left: string, right: string): number {
  return Bun.semver.order(left, right);
}

export function parseMiseVersionOutput(
  output: string,
):
  | { readonly ok: true; readonly version: MiseVersion }
  | { readonly ok: false; readonly firstLine: string } {
  const firstLine = firstNonEmptyLine(output);
  const matched = MISE_VERSION_PREFIX.exec(firstLine)?.[1];
  if (matched !== undefined && isMiseVersion(matched))
    return { ok: true, version: matched };
  return { ok: false, firstLine };
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

function decodeBoundedText(bytes: Uint8Array): string {
  const slice =
    bytes.byteLength > MAX_STDERR_BYTES
      ? bytes.subarray(0, MAX_STDERR_BYTES)
      : bytes;
  return new TextDecoder("utf-8").decode(slice);
}

function isMissingBinaryError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "code") === "ENOENT"
  );
}

function isUntrustedMessage(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return lower.includes("not trusted") || lower.includes("mise trust");
}

type RawProbe =
  | { readonly kind: "missing" }
  | {
      readonly kind: "timed-out";
      readonly command: string;
      readonly limitMilliseconds: number;
    }
  | {
      readonly kind: "done";
      readonly exitCode: number;
      readonly signalCode: NodeJS.Signals | number | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly stderrFirstLine: string;
    };

function runProbe(
  argv: readonly string[],
  options: MiseProbeOptions,
): RawProbe {
  const limitMilliseconds =
    options.timeoutMilliseconds ?? DEFAULT_PROBE_TIMEOUT_MS;
  const command = argv.join(" ");
  let child: ReturnType<typeof Bun.spawnSync>;
  try {
    child = Bun.spawnSync([...argv], {
      cwd: options.cwd,
      env: { ...options.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: limitMilliseconds,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    if (isMissingBinaryError(error)) return { kind: "missing" };
    throw error;
  }
  if (child.exitedDueToTimeout === true)
    return { kind: "timed-out", command, limitMilliseconds };
  const stderr = decodeBoundedText(child.stderr ?? new Uint8Array());
  return {
    kind: "done",
    exitCode: child.exitCode,
    signalCode: child.signalCode ?? null,
    stdout: new TextDecoder("utf-8").decode(child.stdout ?? new Uint8Array()),
    stderr,
    stderrFirstLine: firstNonEmptyLine(stderr),
  };
}

function asStringField(record: object, key: string): string | undefined {
  const value: unknown = Reflect.get(record, key);
  return typeof value === "string" ? value : undefined;
}

function asNullableStringField(
  record: object,
  key: string,
): string | null | undefined {
  const value: unknown = Reflect.get(record, key);
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((entry): entry is string => typeof entry === "string")
  );
}

function parseLockEntry(item: unknown): LockCheckEntry | undefined {
  if (typeof item !== "object" || item === null || Array.isArray(item))
    return undefined;
  const tool = asStringField(item, "tool");
  const version = asStringField(item, "version");
  const platform = asNullableStringField(item, "platform");
  const provenance = asNullableStringField(item, "provenance");
  const rawProblems: unknown = Reflect.get(item, "problems");
  const hasFields =
    tool !== undefined &&
    version !== undefined &&
    platform !== undefined &&
    provenance !== undefined;
  if (!hasFields || !isStringArray(rawProblems)) return undefined;
  return { tool, version, platform, provenance, problems: rawProblems };
}

export function parseLockCheckJson(
  stdout: string,
): readonly LockCheckEntry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const entries: LockCheckEntry[] = [];
  for (const item of parsed) {
    const entry = parseLockEntry(item);
    if (entry === undefined) return undefined;
    entries.push(entry);
  }
  return entries;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readLockPlatformUrl(
  entry: Record<string, unknown>,
  platform: string,
): string | undefined {
  const flat = entry[`platforms.${platform}`];
  const nested = isTable(entry.platforms)
    ? entry.platforms[platform]
    : undefined;
  const target = isTable(flat) ? flat : isTable(nested) ? nested : undefined;
  const url = target?.url;
  return typeof url === "string" && url.trim().length > 0 ? url : undefined;
}

function findBunLockEntry(
  parsed: unknown,
  pin: string,
): Record<string, unknown> | undefined {
  if (!isTable(parsed) || !isTable(parsed.tools)) return undefined;
  const raw = parsed.tools.bun;
  const list: readonly unknown[] = Array.isArray(raw) ? raw : [raw];
  return list.find(
    (entry): entry is Record<string, unknown> =>
      isTable(entry) && entry.version === pin,
  );
}

export function checkedLockPlatforms(
  entries: readonly LockCheckEntry[],
): readonly string[] {
  const platforms = new Set<string>(LOCK_PLATFORMS);
  for (const entry of entries)
    if (entry.tool === "bun" && entry.platform !== null)
      platforms.add(entry.platform);
  return [...platforms];
}

export function lockPlatformsWithUrl(
  lockfileContent: string | null | undefined,
  pin: string,
): ReadonlySet<string> {
  if (lockfileContent === null || lockfileContent === undefined)
    return new Set();
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(lockfileContent);
  } catch {
    return new Set();
  }
  const entry = findBunLockEntry(parsed, pin);
  if (entry === undefined) return new Set();
  const nested = isTable(entry.platforms) ? Object.keys(entry.platforms) : [];
  const flat = Object.keys(entry).flatMap((key) =>
    key.startsWith("platforms.") ? [key.slice("platforms.".length)] : [],
  );
  return new Set(
    [...flat, ...nested].filter(
      (platform) => readLockPlatformUrl(entry, platform) !== undefined,
    ),
  );
}

type DoneProbe = Extract<RawProbe, { readonly kind: "done" }>;

function exitedProbe(probe: DoneProbe): {
  readonly kind: "exited";
  readonly exitCode: number;
  readonly stderrFirstLine: string;
} {
  const stderrFirstLine =
    probe.stderrFirstLine !== ""
      ? probe.stderrFirstLine
      : probe.signalCode !== null
        ? `killed by ${String(probe.signalCode)}`
        : "";
  return { kind: "exited", exitCode: probe.exitCode, stderrFirstLine };
}

function classifyLockProbe(probe: DoneProbe): MiseLockCheckResult {
  if (isUntrustedMessage(probe.stderr))
    return { kind: "untrusted", stderrFirstLine: probe.stderrFirstLine };
  if (
    probe.signalCode !== null ||
    (probe.exitCode !== 0 && probe.exitCode !== 1)
  )
    return exitedProbe(probe);
  const entries = parseLockCheckJson(probe.stdout);
  if (entries === undefined) return exitedProbe(probe);
  const hasReportedProblem = entries.some((entry) => entry.problems.length > 0);
  if (probe.exitCode === 0 || hasReportedProblem)
    return { kind: "ok", entries };
  return exitedProbe(probe);
}

async function runMiseCommand(
  args: readonly string[],
  label: string,
  options: MiseProbeOptions,
): Promise<MiseInstallResult> {
  const limitMilliseconds =
    options.timeoutMilliseconds ?? DEFAULT_INSTALL_TIMEOUT_MS;
  let child: ReturnType<typeof startChild>;
  try {
    child = startChild(args, {
      cwd: options.cwd,
      env: options.env,
      limitMilliseconds,
    });
  } catch (error) {
    if (isMissingBinaryError(error)) return { kind: "missing" };
    throw error;
  }
  const finished = await child.finished;
  switch (finished.kind) {
    case "exited":
      if (finished.timedOut)
        return { kind: "timed-out", command: label, limitMilliseconds };
      if (finished.signalCode !== null || finished.exitCode !== 0)
        return {
          kind: "exited",
          exitCode: finished.exitCode,
          stderrFirstLine: firstNonEmptyLine(finished.stderr),
        };
      return { kind: "ok" };
    case "stream-error":
      throw new Error(`${label} ${streamErrorMessage(finished)}`, {
        cause: finished.error,
      });
    default: {
      const unhandled: never = finished;
      throw new Error(`Unhandled process outcome: ${String(unhandled)}`);
    }
  }
}

export function createMiseAdapter(): MiseAdapter {
  return {
    version(options): MiseVersionResult {
      const probe = runProbe(["mise", "--version"], options);
      if (probe.kind !== "done") return probe;
      if (probe.signalCode !== null || probe.exitCode !== 0)
        return {
          kind: "exited",
          exitCode: probe.exitCode,
          stderrFirstLine: probe.stderrFirstLine,
        };
      const parsed = parseMiseVersionOutput(probe.stdout);
      if (!parsed.ok)
        return { kind: "invalid-version", firstLine: parsed.firstLine };
      return { kind: "ok", version: parsed.version };
    },
    checkLock(options): MiseLockCheckResult {
      const probe = runProbe(["mise", ...LOCK_CHECK_ARGS], options);
      return probe.kind === "done" ? classifyLockProbe(probe) : probe;
    },
    whichBun(options): MisePathResult {
      const probe = runProbe(["mise", "which", "bun"], options);
      if (probe.kind !== "done") return probe;
      if (isUntrustedMessage(probe.stderr))
        return { kind: "untrusted", stderrFirstLine: probe.stderrFirstLine };
      if (probe.signalCode !== null || probe.exitCode !== 0)
        return {
          kind: "exited",
          exitCode: probe.exitCode,
          stderrFirstLine: probe.stderrFirstLine,
        };
      return { kind: "ok", path: firstNonEmptyLine(probe.stdout) };
    },
    installLocked(options): Promise<MiseInstallResult> {
      return runMiseCommand(
        ["mise", "install", "--locked"],
        "mise install --locked",
        options,
      );
    },
    lockBun(options): Promise<MiseLockResult> {
      return runMiseCommand(
        ["mise", "lock", "bun", "--platform", LOCK_PLATFORMS_ARG],
        LOCK_COMMAND,
        options,
      );
    },
    bunVersionAt(bunPath, options): BunVersionProbeResult {
      const probe = runProbe([bunPath, "--version"], options);
      if (probe.kind !== "done") return probe;
      if (probe.signalCode !== null || probe.exitCode !== 0)
        return {
          kind: "exited",
          exitCode: probe.exitCode,
          stderrFirstLine: probe.stderrFirstLine,
        };
      return { kind: "ok", version: firstNonEmptyLine(probe.stdout) };
    },
  };
}
