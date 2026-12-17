import { writeSync } from "node:fs";
import { userInfo } from "node:os";
import { contractFor } from "agent-cli-kernel";
import { runEntry } from "../scripts/refusal-entry.ts";
import { commands } from "./commands.ts";
import { credentialLoader } from "./credentials.ts";
import { securityKeychainAdapter } from "./keychain.ts";
import type {
  HelperHost,
  HelperSignal,
  HelperSignalSeam,
} from "./login-helper.ts";
import { runLoginHelper } from "./login-helper.ts";
import { readRootLoginConfigPath } from "./root-config.ts";
import { IsoTimestamp } from "./rules.ts";

void contractFor({
  cli: "compass-login-helper",
  commands,
  installedAddons: [],
});

function writeAndDrainStderr(line: string): Promise<void> {
  const bytes = Buffer.from(line, "utf8");
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(2, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) break;
    offset += written;
  }
  return Promise.resolve();
}

function registerProcessSignals(
  handler: (signal: HelperSignal) => void,
): HelperSignalSeam {
  const onSigint = (): void => {
    handler("SIGINT");
  };
  const onSigterm = (): void => {
    handler("SIGTERM");
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return {
    dispose(): void {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    },
  };
}

function defaultExpectedAclPrincipal(): string | undefined {
  const uid = process.getuid ? process.getuid() : 0;
  if (uid === 0) return undefined;
  return `user:${userInfo().username}`;
}

function defaultRepeatSignal(signal: HelperSignal): void {
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
}

async function main(): Promise<number> {
  const expectedAclPrincipal = defaultExpectedAclPrincipal();
  const host: HelperHost = {
    configPath: readRootLoginConfigPath(process.env),
    expectedUid: 0,
    ...(expectedAclPrincipal === undefined ? {} : { expectedAclPrincipal }),
    loadLoginCredentials: credentialLoader(process.env),
    keychain: securityKeychainAdapter(),
    clock: () => IsoTimestamp.fromDate(new Date()),
    writeStderr: writeAndDrainStderr,
    registerSignals: registerProcessSignals,
    onRepeatSignal: defaultRepeatSignal,
  };
  return await runLoginHelper(process.argv.slice(2), host);
}

if (import.meta.main)
  await runEntry(
    {
      check: "compass-login-helper",
      repair:
        "check the login config path and environment, then run compass-login-helper --help.",
    },
    main,
  );
