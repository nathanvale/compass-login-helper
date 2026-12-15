import { writeSync } from "node:fs";
import { join } from "node:path";
import { contractFor } from "agent-cli-kernel";
import { commands } from "./commands.ts";
import { credentialLoader } from "./credentials.ts";
import { securityKeychainAdapter } from "./keychain.ts";
import type {
  HelperHost,
  HelperSignal,
  HelperSignalSeam,
} from "./login-helper.ts";
import { runLoginHelper } from "./login-helper.ts";
import { IsoTimestamp } from "./rules.ts";

void contractFor({
  cli: "compass-login-helper",
  commands,
  installedAddons: [],
});

function defaultConfigPath(): string {
  return join("/", "usr", "local", "etc", "compass", "login.json");
}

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

function defaultRepeatSignal(signal: HelperSignal): void {
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
}

if (import.meta.main) {
  const host: HelperHost = {
    configPath: defaultConfigPath(),
    expectedUid: 0,
    loadLoginCredentials: credentialLoader(process.env),
    keychain: securityKeychainAdapter(),
    clock: () => IsoTimestamp.fromDate(new Date()),
    writeStderr: writeAndDrainStderr,
    registerSignals: registerProcessSignals,
    onRepeatSignal: defaultRepeatSignal,
  };
  process.exitCode = await runLoginHelper(process.argv.slice(2), host);
}
