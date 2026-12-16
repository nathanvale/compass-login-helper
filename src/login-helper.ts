import type { BrowserLoginRunner } from "./browser-login.ts";
import { runPlaywrightLogin } from "./browser-login.ts";
import type { CredentialLoader } from "./credentials.ts";
import type { KeychainAdapter } from "./keychain.ts";
import type { LoginOutcome } from "./login-outcome.ts";
import { browserOutcomeCause, redactedLoginOutcome } from "./login-outcome.ts";
import type { ReadAcl, RootLoginConfig } from "./root-config.ts";
import { checkExecutableCustody, readRootLoginConfig } from "./root-config.ts";
import type { IsoTimestamp, RuleCheck } from "./rules.ts";
import { redactedSecretText } from "./rules.ts";
import type { CircuitOpenCause } from "./state-guard.ts";
import {
  helperLock,
  readCircuitBreaker,
  recordCircuitBreaker,
  runCircuitReset,
} from "./state-guard.ts";

export type HelperSignal = "SIGINT" | "SIGTERM";

export type HelperSignalSeam = {
  readonly dispose: () => void;
};

export type HelperHost = {
  readonly configPath: string | RuleCheck<string>;
  readonly expectedUid: number;
  readonly expectedAclPrincipal?: string;
  readonly rootChainBoundary?: string;
  readonly readAcl?: ReadAcl;
  readonly loadLoginCredentials: CredentialLoader;
  readonly keychain: KeychainAdapter;
  readonly clock: () => IsoTimestamp;
  readonly writeStderr: (line: string) => Promise<void>;
  readonly registerSignals?: (
    handler: (signal: HelperSignal) => void,
  ) => HelperSignalSeam;
  readonly onRepeatSignal?: (signal: HelperSignal, exitCode: number) => void;
  readonly browserRunner?: BrowserLoginRunner;
  readonly spkiAllowlist?: readonly string[];
  readonly ephemeralRoot?: string;
  readonly shutdownMilliseconds?: number;
  readonly disableSandboxForTest?: boolean;
};

type ParsedMode =
  | { readonly ok: true; readonly mode: "login" | "reset-circuit" }
  | { readonly ok: false; readonly detail: string };

function parseCliArgs(args: readonly string[]): ParsedMode {
  if (args.length === 1 && args[0] === "--login")
    return { ok: true, mode: "login" };
  if (args.length === 1 && args[0] === "--reset-circuit")
    return { ok: true, mode: "reset-circuit" };
  return {
    ok: false,
    detail: "Unsupported arguments. Use exactly --login or --reset-circuit.",
  };
}

type SyncCleanupRegistry = (cleanup: () => void) => () => void;

async function runResetFlow(
  config: RootLoginConfig,
  registerSyncCleanup: SyncCleanupRegistry,
): Promise<LoginOutcome> {
  const lockResult = await helperLock(config.lockFilePath);
  if (!lockResult.ok) return { kind: "lock-held", detail: lockResult.reason };
  const unregisterLock = registerSyncCleanup(lockResult.value.releaseSync);
  try {
    const resetResult = await runCircuitReset(config.circuitBreakerPath);
    if (!resetResult.ok)
      return { kind: "config-refused", detail: resetResult.reason };
    return { kind: "reset-complete" };
  } finally {
    await lockResult.value.release();
    unregisterLock();
  }
}

async function recordFailureAndReturn(
  circuitBreakerPath: string,
  cause: CircuitOpenCause,
  clock: () => IsoTimestamp,
  outcome: LoginOutcome,
): Promise<LoginOutcome> {
  const recorded = await recordCircuitBreaker(circuitBreakerPath, {
    kind: "open",
    cause,
    openedAt: clock(),
  });
  if (!recorded.ok) {
    return {
      kind: "config-refused",
      detail: `${recorded.reason} (${cause}).`,
    };
  }
  return outcome;
}

async function executeLockedLogin(
  config: RootLoginConfig,
  host: HelperHost,
  chromiumExecutablePath: string,
  signal: AbortSignal,
  secrets: string[],
  registerSyncCleanup: SyncCleanupRegistry,
): Promise<LoginOutcome> {
  const breaker = await readCircuitBreaker(
    config.circuitBreakerPath,
    host.clock,
  );
  if (breaker.kind === "open") {
    return {
      kind: "circuit-open",
      cause: breaker.cause,
      openedAt: breaker.openedAt,
    };
  }

  const credentialsResult = await host.loadLoginCredentials(config);
  if (!credentialsResult.ok) {
    return {
      kind: "credentials-unavailable",
      detail: credentialsResult.reason,
    };
  }
  secrets.push(credentialsResult.value.password.reveal());

  const runSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(config.timeoutMilliseconds.value),
  ]);
  const runner = host.browserRunner ?? runPlaywrightLogin;
  const browserResult = await runner({
    credentials: credentialsResult.value,
    chromiumExecutablePath,
    timeoutMilliseconds: config.timeoutMilliseconds,
    signal: runSignal,
    registerSyncCleanup,
    ...(host.spkiAllowlist === undefined
      ? {}
      : { spkiAllowlist: host.spkiAllowlist }),
    ...(host.ephemeralRoot === undefined
      ? {}
      : { ephemeralRoot: host.ephemeralRoot }),
    ...(host.shutdownMilliseconds === undefined
      ? {}
      : { shutdownMilliseconds: host.shutdownMilliseconds }),
    ...(host.disableSandboxForTest === undefined
      ? {}
      : { disableSandboxForTest: host.disableSandboxForTest }),
  });

  if (browserResult.kind !== "minted") {
    const mapped = browserOutcomeCause(browserResult);
    return await recordFailureAndReturn(
      config.circuitBreakerPath,
      mapped.cause,
      host.clock,
      mapped.loginOutcome,
    );
  }

  secrets.push(browserResult.session.reveal());
  const keychainResult = await host.keychain(
    config.portalOrigin,
    browserResult.session,
    runSignal,
  );
  if (!keychainResult.ok) {
    const fallback: LoginOutcome = runSignal.aborted
      ? { kind: "timeout", detail: keychainResult.reason }
      : { kind: "config-refused", detail: keychainResult.reason };
    return await recordFailureAndReturn(
      config.circuitBreakerPath,
      "keychain-error",
      host.clock,
      fallback,
    );
  }
  return { kind: "minted" };
}

async function runLoginFlow(
  config: RootLoginConfig,
  host: HelperHost,
  signal: AbortSignal,
  secrets: string[],
  registerSyncCleanup: SyncCleanupRegistry,
): Promise<LoginOutcome> {
  const execCheck = await checkExecutableCustody(
    config.chromiumExecutablePath,
    host.expectedUid,
    host.rootChainBoundary === undefined
      ? {}
      : { rootChainBoundary: host.rootChainBoundary },
  );
  if (!execCheck.ok)
    return { kind: "config-refused", detail: execCheck.reason };

  const lockResult = await helperLock(config.lockFilePath);
  if (!lockResult.ok) return { kind: "lock-held", detail: lockResult.reason };
  const unregisterLock = registerSyncCleanup(lockResult.value.releaseSync);

  try {
    return await executeLockedLogin(
      config,
      host,
      execCheck.value,
      signal,
      secrets,
      registerSyncCleanup,
    );
  } finally {
    await lockResult.value.release();
    unregisterLock();
  }
}

function signalExitCode(signal: HelperSignal): number {
  return signal === "SIGINT" ? 130 : 143;
}

async function dispatchLoginHelper(
  args: readonly string[],
  host: HelperHost,
  signal: AbortSignal,
  secrets: string[],
  registerSyncCleanup: SyncCleanupRegistry,
): Promise<LoginOutcome> {
  const parsedMode = parseCliArgs(args);
  if (!parsedMode.ok) return { kind: "usage", detail: parsedMode.detail };
  let configPath: string;
  if (typeof host.configPath === "string") {
    configPath = host.configPath;
  } else if (host.configPath.ok) {
    configPath = host.configPath.value;
  } else {
    return { kind: "config-refused", detail: host.configPath.reason };
  }
  const configResult = await readRootLoginConfig({
    configPath,
    expectedUid: host.expectedUid,
    ...(host.expectedAclPrincipal === undefined
      ? {}
      : { expectedAclPrincipal: host.expectedAclPrincipal }),
    ...(host.rootChainBoundary === undefined
      ? {}
      : { rootChainBoundary: host.rootChainBoundary }),
    ...(host.readAcl === undefined ? {} : { readAcl: host.readAcl }),
    signal,
  });
  if (!configResult.ok)
    return { kind: "config-refused", detail: configResult.reason };
  if (parsedMode.mode === "reset-circuit")
    return await runResetFlow(configResult.value, registerSyncCleanup);
  return await runLoginFlow(
    configResult.value,
    host,
    signal,
    secrets,
    registerSyncCleanup,
  );
}

export async function runLoginHelper(
  args: readonly string[],
  host: HelperHost,
): Promise<number> {
  const secrets: string[] = [];
  const controller = new AbortController();
  const syncCleanups = new Set<() => void>();
  let signalCount = 0;
  let repeatExitCode: number | null = null;
  let stderrWritten = false;

  const registerSyncCleanup: SyncCleanupRegistry = (cleanup) => {
    syncCleanups.add(cleanup);
    return () => {
      syncCleanups.delete(cleanup);
    };
  };

  const runSyncCleanups = (): void => {
    const pending = [...syncCleanups];
    syncCleanups.clear();
    for (const cleanup of pending) {
      try {
        cleanup();
      } catch {
        continue;
      }
    }
  };

  const registration = host.registerSignals?.((signal) => {
    signalCount += 1;
    if (signalCount === 1) {
      controller.abort();
      return;
    }
    controller.abort();
    const code = signalExitCode(signal);
    repeatExitCode = code;
    runSyncCleanups();
    if (!stderrWritten) {
      stderrWritten = true;
      const serialized = redactedLoginOutcome(
        {
          kind: "timeout",
          detail: `Login helper terminated by repeated ${signal}.`,
        },
        secrets,
      );
      void host.writeStderr(serialized.line);
    }
    host.onRepeatSignal?.(signal, code);
  });

  let outcome: LoginOutcome;
  try {
    outcome = await dispatchLoginHelper(
      args,
      host,
      controller.signal,
      secrets,
      registerSyncCleanup,
    );
  } catch (error) {
    const detail = redactedSecretText(
      error instanceof Error ? error.message : String(error),
      secrets,
    );
    outcome = controller.signal.aborted
      ? { kind: "timeout", detail: "Login helper aborted by signal." }
      : { kind: "config-refused", detail };
  } finally {
    registration?.dispose();
  }

  const serialized = redactedLoginOutcome(outcome, secrets);
  if (!stderrWritten) {
    stderrWritten = true;
    await host.writeStderr(serialized.line);
  }
  return repeatExitCode ?? serialized.exitCode;
}
