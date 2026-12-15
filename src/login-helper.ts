import type {
  BrowserLoginOutcome,
  BrowserLoginRefusal,
  BrowserLoginRunner,
} from "./browser-login.ts";
import { runPlaywrightLogin } from "./browser-login.ts";
import type { CredentialLoader } from "./credentials.ts";
import type { KeychainAdapter } from "./keychain.ts";
import type { ReadAcl, RootLoginConfig } from "./root-config.ts";
import { checkExecutableCustody, readRootLoginConfig } from "./root-config.ts";
import type { IsoTimestamp } from "./rules.ts";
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

type LoginOutcome =
  | { readonly kind: "minted" }
  | { readonly kind: "reset-complete" }
  | { readonly kind: "usage"; readonly detail: string }
  | { readonly kind: "config-refused"; readonly detail: string }
  | { readonly kind: "credentials-unavailable"; readonly detail: string }
  | { readonly kind: "lock-held"; readonly detail: string }
  | {
      readonly kind: "circuit-open";
      readonly cause: CircuitOpenCause;
      readonly openedAt: IsoTimestamp;
    }
  | BrowserLoginRefusal;

type WireRecord = {
  readonly outcome: LoginOutcome["kind"];
  readonly code:
    | "DOMAIN_COMPASS_LOGIN_HANDOFF"
    | "DOMAIN_COMPASS_LOGIN_CIRCUIT_OPEN"
    | null;
  readonly repair: string | null;
};

export type HelperHost = {
  readonly configPath: string;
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

function mapOutcomeToWire(outcome: LoginOutcome): {
  readonly exitCode: number;
  readonly wire: WireRecord;
} {
  switch (outcome.kind) {
    case "minted":
      return {
        exitCode: 0,
        wire: { outcome: "minted", code: null, repair: null },
      };
    case "reset-complete":
      return {
        exitCode: 0,
        wire: { outcome: "reset-complete", code: null, repair: null },
      };
    case "usage":
      return {
        exitCode: 2,
        wire: {
          outcome: "usage",
          code: null,
          repair: `${outcome.detail} Run compass-login-helper --login or --reset-circuit.`,
        },
      };
    case "config-refused":
      return {
        exitCode: 3,
        wire: {
          outcome: "config-refused",
          code: null,
          repair: `${outcome.detail} Fix Root login config custody and retry.`,
        },
      };
    case "credentials-unavailable":
      return {
        exitCode: 3,
        wire: {
          outcome: "credentials-unavailable",
          code: null,
          repair: `${outcome.detail} Invoke through credentials exec.`,
        },
      };
    case "lock-held":
      return {
        exitCode: 3,
        wire: {
          outcome: "lock-held",
          code: null,
          repair: `${outcome.detail} Wait for the active login run to finish.`,
        },
      };
    case "circuit-open":
      return {
        exitCode: 3,
        wire: {
          outcome: "circuit-open",
          code: "DOMAIN_COMPASS_LOGIN_CIRCUIT_OPEN",
          repair: `Circuit breaker opened at ${outcome.openedAt.value} (${outcome.cause}). Resolve the cause and run --reset-circuit.`,
        },
      };
    case "mfa-wall":
      return {
        exitCode: 4,
        wire: {
          outcome: "mfa-wall",
          code: "DOMAIN_COMPASS_LOGIN_HANDOFF",
          repair: `${outcome.detail} Sign in manually in a browser and import the session.`,
        },
      };
    case "captcha-wall":
      return {
        exitCode: 4,
        wire: {
          outcome: "captcha-wall",
          code: "DOMAIN_COMPASS_LOGIN_HANDOFF",
          repair: `${outcome.detail} Complete CAPTCHA manually in a browser and import the session.`,
        },
      };
    case "selector-drift":
      return {
        exitCode: 4,
        wire: {
          outcome: "selector-drift",
          code: "DOMAIN_COMPASS_LOGIN_HANDOFF",
          repair: `${outcome.detail} Update selectors in Root login config and reset the circuit.`,
        },
      };
    case "unexpected-origin":
      return {
        exitCode: 4,
        wire: {
          outcome: "unexpected-origin",
          code: "DOMAIN_COMPASS_LOGIN_HANDOFF",
          repair: `${outcome.detail} Verify Portal origin and sign in manually if needed.`,
        },
      };
    case "credentials-rejected":
      return {
        exitCode: 4,
        wire: {
          outcome: "credentials-rejected",
          code: "DOMAIN_COMPASS_LOGIN_HANDOFF",
          repair: `${outcome.detail} Verify Portal credentials, then run --reset-circuit.`,
        },
      };
    case "tls-error":
      return {
        exitCode: 75,
        wire: {
          outcome: "tls-error",
          code: null,
          repair: `${outcome.detail} Check network and Portal TLS certificate, then reset the circuit.`,
        },
      };
    case "timeout":
      return {
        exitCode: 75,
        wire: {
          outcome: "timeout",
          code: null,
          repair: `${outcome.detail} Retry after verifying Portal reachability and resetting the circuit.`,
        },
      };
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

function browserFailureToCause(
  outcome: Exclude<BrowserLoginOutcome, { readonly kind: "minted" }>,
): { readonly cause: CircuitOpenCause; readonly loginOutcome: LoginOutcome } {
  switch (outcome.kind) {
    case "mfa-wall":
      return { cause: "mfa-wall", loginOutcome: outcome };
    case "captcha-wall":
      return { cause: "captcha-wall", loginOutcome: outcome };
    case "selector-drift":
      return { cause: "selector-drift", loginOutcome: outcome };
    case "unexpected-origin":
      return { cause: "unexpected-origin", loginOutcome: outcome };
    case "credentials-rejected":
      return { cause: "credentials-rejected", loginOutcome: outcome };
    case "tls-error":
      return { cause: "tls-error", loginOutcome: outcome };
    case "timeout":
      return { cause: "timeout", loginOutcome: outcome };
    case "browser-error":
      return {
        cause: "browser-error",
        loginOutcome: { kind: "config-refused", detail: outcome.detail },
      };
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

async function runResetFlow(config: RootLoginConfig): Promise<LoginOutcome> {
  const lockResult = await helperLock(config.lockFilePath);
  if (!lockResult.ok) return { kind: "lock-held", detail: lockResult.reason };
  try {
    const resetResult = await runCircuitReset(config.circuitBreakerPath);
    if (!resetResult.ok)
      return { kind: "config-refused", detail: resetResult.reason };
    return { kind: "reset-complete" };
  } finally {
    await lockResult.value.release();
  }
}

async function runLoginFlow(
  config: RootLoginConfig,
  host: HelperHost,
  signal: AbortSignal,
  secrets: string[],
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

  try {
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
      chromiumExecutablePath: execCheck.value,
      timeoutMilliseconds: config.timeoutMilliseconds,
      signal: runSignal,
      ...(host.spkiAllowlist === undefined
        ? {}
        : { spkiAllowlist: host.spkiAllowlist }),
      ...(host.ephemeralRoot === undefined
        ? {}
        : { ephemeralRoot: host.ephemeralRoot }),
      ...(host.shutdownMilliseconds === undefined
        ? {}
        : { shutdownMilliseconds: host.shutdownMilliseconds }),
    });

    if (browserResult.kind !== "minted") {
      const mapped = browserFailureToCause(browserResult);
      await recordCircuitBreaker(config.circuitBreakerPath, {
        kind: "open",
        cause: mapped.cause,
        openedAt: host.clock(),
      });
      return mapped.loginOutcome;
    }

    secrets.push(browserResult.session.reveal());
    const keychainResult = await host.keychain(
      config.portalOrigin,
      browserResult.session,
      runSignal,
    );
    if (!keychainResult.ok) {
      await recordCircuitBreaker(config.circuitBreakerPath, {
        kind: "open",
        cause: "keychain-error",
        openedAt: host.clock(),
      });
      if (runSignal.aborted)
        return { kind: "timeout", detail: keychainResult.reason };
      return { kind: "config-refused", detail: keychainResult.reason };
    }

    return { kind: "minted" };
  } finally {
    await lockResult.value.release();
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
): Promise<LoginOutcome> {
  const parsedMode = parseCliArgs(args);
  if (!parsedMode.ok) return { kind: "usage", detail: parsedMode.detail };
  const configResult = await readRootLoginConfig({
    configPath: host.configPath,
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
    return await runResetFlow(configResult.value);
  return await runLoginFlow(configResult.value, host, signal, secrets);
}

export async function runLoginHelper(
  args: readonly string[],
  host: HelperHost,
): Promise<number> {
  const secrets: string[] = [];
  const controller = new AbortController();
  let signalCount = 0;
  let repeatExitCode: number | null = null;

  const registration = host.registerSignals?.((signal) => {
    signalCount += 1;
    if (signalCount === 1) {
      controller.abort();
      return;
    }
    const code = signalExitCode(signal);
    repeatExitCode = code;
    host.onRepeatSignal?.(signal, code);
  });

  let outcome: LoginOutcome;
  try {
    outcome = await dispatchLoginHelper(args, host, controller.signal, secrets);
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

  const mapped = mapOutcomeToWire(outcome);
  const safeWire: WireRecord = {
    outcome: mapped.wire.outcome,
    code: mapped.wire.code,
    repair:
      mapped.wire.repair === null
        ? null
        : redactedSecretText(mapped.wire.repair, secrets),
  };
  await host.writeStderr(`${JSON.stringify(safeWire)}\n`);
  return repeatExitCode ?? mapped.exitCode;
}
