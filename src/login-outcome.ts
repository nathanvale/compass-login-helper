import type {
  BrowserLoginOutcome,
  BrowserLoginRefusal,
} from "./browser-login.ts";
import type { IsoTimestamp } from "./rules.ts";
import { redactedSecretText } from "./rules.ts";
import type { CircuitOpenCause } from "./state-guard.ts";

export type LoginOutcome =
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

export function browserOutcomeCause(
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

export function redactedLoginOutcome(
  outcome: LoginOutcome,
  secrets: readonly string[],
): { readonly exitCode: number; readonly line: string } {
  const mapped = mapOutcomeToWire(outcome);
  const safeWire: WireRecord = {
    outcome: mapped.wire.outcome,
    code: mapped.wire.code,
    repair:
      mapped.wire.repair === null
        ? null
        : redactedSecretText(mapped.wire.repair, secrets),
  };
  return { exitCode: mapped.exitCode, line: `${JSON.stringify(safeWire)}\n` };
}
