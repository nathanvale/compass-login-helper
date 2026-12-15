import { join } from "node:path";
import { processGroupEnvironment, runProcessGroup } from "./process-group.ts";
import type { PortalOrigin, RedactedSession, RuleCheck } from "./rules.ts";
import { ruleRefusal, ruleValue } from "./rules.ts";

const keychainService = "compass.session";
const encodedPrefix = "b64:";
const defaultTimeoutMilliseconds = 10_000;
const defaultShutdownMilliseconds = 1_000;
const defaultOutputLimitBytes = 4_096;
const maxSecurityCommandBytes = 4_095;

export type KeychainAdapter = (
  origin: PortalOrigin,
  session: RedactedSession,
  signal: AbortSignal,
) => Promise<RuleCheck<true>>;

type SecurityKeychainOptions = {
  readonly executablePath?: string;
  readonly timeoutMilliseconds?: number;
  readonly shutdownMilliseconds?: number;
  readonly outputLimitBytes?: number;
};

function encodeStoredSession(session: RedactedSession): string {
  return `${encodedPrefix}${Buffer.from(session.reveal(), "utf8").toString("base64")}`;
}

function formatSecurityInput(
  origin: PortalOrigin,
  session: RedactedSession,
): string {
  const encoded = encodeStoredSession(session);
  return `add-generic-password -U -s "${keychainService}" -a "${origin.value}" -w "${encoded}"\n`;
}

function defaultSecurityExecutablePath(): string {
  return join("/", "usr", "bin", "security");
}

export function securityKeychainAdapter(
  options: SecurityKeychainOptions = {},
): KeychainAdapter {
  const executable = options.executablePath ?? defaultSecurityExecutablePath();
  const timeoutMilliseconds =
    options.timeoutMilliseconds ?? defaultTimeoutMilliseconds;
  const shutdownMilliseconds =
    options.shutdownMilliseconds ?? defaultShutdownMilliseconds;
  const outputLimitBytes = options.outputLimitBytes ?? defaultOutputLimitBytes;

  return async (origin, session, signal): Promise<RuleCheck<true>> => {
    const commandLine = formatSecurityInput(origin, session);
    if (Buffer.byteLength(commandLine, "utf8") >= maxSecurityCommandBytes) {
      return ruleRefusal(
        "Keychain command exceeds macOS security -i 4095-byte line limit.",
      );
    }
    let result;
    try {
      result = await runProcessGroup({
        executable,
        args: ["-i"],
        input: new TextEncoder().encode(commandLine),
        env: processGroupEnvironment(),
        timeoutMilliseconds,
        shutdownMilliseconds,
        outputLimitBytes,
        signal,
      });
    } catch {
      return ruleRefusal(
        "Failed to invoke macOS security executable for Keychain.",
      );
    }
    if (result.aborted || result.timedOut)
      return ruleRefusal("Keychain write timed out or was aborted.");
    if (result.stdoutTruncated || result.stderrTruncated)
      return ruleRefusal(
        "Keychain command output exceeded the 4 KiB safety limit.",
      );
    if (result.signalCode !== null)
      return ruleRefusal(
        `Keychain command terminated by signal ${String(result.signalCode)}.`,
      );
    if (result.exitCode !== 0)
      return ruleRefusal(
        `Keychain command exited with code ${String(result.exitCode)}.`,
      );
    return ruleValue(true);
  };
}
