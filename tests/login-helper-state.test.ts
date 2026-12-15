import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { credentialLoader } from "../src/credentials.ts";
import type { HelperHost, HelperSignal } from "../src/login-helper.ts";
import { runLoginHelper } from "../src/login-helper.ts";
import {
  processGroupEnvironment,
  runProcessGroup,
} from "../src/process-group.ts";
import type { ReadAcl } from "../src/root-config.ts";
import { IsoTimestamp, readRuleEntry } from "../src/rules.ts";
import {
  helperLock,
  readCircuitBreaker,
  recordCircuitBreaker,
  runCircuitReset,
} from "../src/state-guard.ts";
import { testFolder } from "./support/test-folder.ts";

const passwordEnvVar = "COMPASS_LOGIN_PASSWORD";

const fixedClock = (): IsoTimestamp => {
  const parsed = IsoTimestamp.parse("2026-12-15T10:00:00.000Z");
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
};

const readOnlyAcl: ReadAcl = () =>
  Promise.resolve({
    ok: true,
    value: [
      { principal: "user:owner", action: "allow", permissions: ["read"] },
    ],
  });

const currentUid = (): number => (process.getuid ? process.getuid() : 0);

function createStateFixture(root: string): {
  readonly configPath: string;
  readonly lockFilePath: string;
  readonly circuitBreakerPath: string;
} {
  for (const sub of ["etc", "bin", "state"]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o700 });
  }
  const chromiumPath = join(root, "bin", "chromium");
  writeFileSync(chromiumPath, "#!/bin/sh\nexit 0\n");
  chmodSync(chromiumPath, 0o500);
  const configPath = join(root, "etc", "login.json");
  const lockFilePath = join(root, "state", "helper.lock");
  const circuitBreakerPath = join(root, "state", "circuit.json");
  const payload = {
    portalOrigin: "https://school.compass.education",
    loginPath: "/login.aspx",
    username: "parent@example.edu",
    chromiumExecutablePath: chromiumPath,
    lockFilePath,
    circuitBreakerPath,
    timeoutMilliseconds: 15_000,
    selectors: {
      usernameInput: "#username",
      passwordInput: "#password",
      submitButton: "#submit",
      postLoginMarker: "#portal-home",
      mfaMarker: "#mfa-challenge",
      captchaMarker: "#captcha-challenge",
      errorMarker: "#login-error",
    },
  };
  writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`);
  chmodSync(configPath, 0o400);
  return { configPath, lockFilePath, circuitBreakerPath };
}

function createTestHost(
  root: string,
  configPath: string,
  stderrLines: string[],
  overrides: Partial<HelperHost> = {},
): HelperHost {
  return {
    configPath,
    expectedUid: currentUid(),
    rootChainBoundary: root,
    readAcl: readOnlyAcl,
    loadLoginCredentials: credentialLoader({
      [passwordEnvVar]: "default-test-secret",
    }),
    keychain: () => Promise.resolve({ ok: true, value: true }),
    clock: fixedClock,
    writeStderr: (line) => {
      stderrLines.push(line);
      return Promise.resolve();
    },
    ...overrides,
  };
}

function lastStderrRecord(stderrLines: readonly string[]): unknown {
  return JSON.parse(stderrLines.at(-1) ?? "{}");
}

function rewriteConfig(configPath: string, content: string): void {
  chmodSync(configPath, 0o600);
  writeFileSync(configPath, content);
  chmodSync(configPath, 0o400);
}

describe("lock, 1-failure circuit breaker, credentials seam, and signal handling", () => {
  test("serializes concurrent runs, trips breaker on 1 failure, fails closed on corrupt JSON, and resets", async () => {
    const root = testFolder("state-guard-");
    try {
      const { configPath, lockFilePath, circuitBreakerPath } =
        createStateFixture(root);
      const stderrLines: string[] = [];

      const baseHost = createTestHost(root, configPath, stderrLines, {
        loadLoginCredentials: credentialLoader({
          [passwordEnvVar]: "top-secret-password-99",
        }),
        browserRunner: () =>
          Promise.resolve({
            kind: "mfa-wall",
            detail: "MFA required for top-secret-password-99",
          }),
      });

      const held = await helperLock(lockFilePath);
      expect(held.ok).toBe(true);
      const contendedCode = await runLoginHelper(["--login"], baseHost);
      expect(contendedCode, stderrLines.at(-1)).toBe(3);
      expect(lastStderrRecord(stderrLines)).toMatchObject({
        outcome: "lock-held",
        code: null,
      });
      if (held.ok) await held.value.release();

      const firstFail = await runLoginHelper(["--login"], baseHost);
      const firstLine = stderrLines.at(-1) ?? "";
      expect(firstFail, firstLine).toBe(4);
      expect(firstLine).not.toContain("top-secret-password-99");
      expect(JSON.parse(firstLine)).toMatchObject({
        outcome: "mfa-wall",
        code: "DOMAIN_COMPASS_LOGIN_HANDOFF",
      });
      expect(statSync(circuitBreakerPath).mode & 0o777).toBe(0o600);

      let browserCalledSecondTime = false;
      const secondRun = await runLoginHelper(["--login"], {
        ...baseHost,
        browserRunner: () => {
          browserCalledSecondTime = true;
          return Promise.resolve({
            kind: "mfa-wall",
            detail: "should not run",
          });
        },
      });
      expect(secondRun, stderrLines.at(-1)).toBe(3);
      expect(browserCalledSecondTime).toBe(false);
      expect(lastStderrRecord(stderrLines)).toMatchObject({
        outcome: "circuit-open",
        code: "DOMAIN_COMPASS_LOGIN_CIRCUIT_OPEN",
      });

      writeFileSync(circuitBreakerPath, "{not valid json");
      expect(
        await readCircuitBreaker(circuitBreakerPath, fixedClock),
      ).toMatchObject({ kind: "open", cause: "corrupt-state" });

      const resetCode = await runLoginHelper(["--reset-circuit"], baseHost);
      expect(resetCode, stderrLines.at(-1)).toBe(0);
      expect(await readCircuitBreaker(circuitBreakerPath, fixedClock)).toEqual({
        kind: "closed",
      });

      await recordCircuitBreaker(circuitBreakerPath, { kind: "closed" });
      await runCircuitReset(circuitBreakerPath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("handles missing credentials cleanly and aborts on first signal / exits 128+sig on second", async () => {
    const root = testFolder("signals-");
    try {
      const { configPath } = createStateFixture(root);
      const stderrLines: string[] = [];

      const missingCredCode = await runLoginHelper(
        ["--login"],
        createTestHost(root, configPath, stderrLines, {
          loadLoginCredentials: credentialLoader({}),
        }),
      );
      expect(missingCredCode, stderrLines.at(-1)).toBe(3);
      expect(lastStderrRecord(stderrLines)).toMatchObject({
        outcome: "credentials-unavailable",
      });

      let triggerSignal: ((signal: HelperSignal) => void) | undefined;
      const repeatCodes: number[] = [];
      const runCode = await runLoginHelper(
        ["--login"],
        createTestHost(root, configPath, stderrLines, {
          registerSignals: (handler) => {
            triggerSignal = handler;
            return { dispose: () => undefined };
          },
          onRepeatSignal: (_signal, code) => {
            repeatCodes.push(code);
          },
          browserRunner: ({ signal }) =>
            new Promise((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  triggerSignal?.("SIGINT");
                  resolve({ kind: "timeout", detail: "Aborted by signal." });
                },
                { once: true },
              );
              triggerSignal?.("SIGINT");
            }),
        }),
      );
      expect(repeatCodes).toEqual([130]);
      expect(runCode, stderrLines.at(-1)).toBe(130);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("recovers stale lock from dead PID, serializes concurrent stale recovery, and refuses live PID or symlink lock", async () => {
    const root = testFolder("stale-lock-");
    try {
      const lockFilePath = join(root, "helper.lock");
      writeFileSync(lockFilePath, `${JSON.stringify({ pid: 999_999 })}\n`);
      const recovered = await helperLock(lockFilePath);
      expect(recovered.ok).toBe(true);
      if (recovered.ok) {
        const lockContent: unknown = JSON.parse(
          readFileSync(lockFilePath, "utf8"),
        );
        expect(readRuleEntry(lockContent, "pid")).toBe(process.pid);
        expect(typeof readRuleEntry(lockContent, "createdAt")).toBe("string");
        expect(statSync(lockFilePath).mode & 0o777).toBe(0o600);
        await recovered.value.release();
      }

      for (let attempt = 0; attempt < 5; attempt += 1) {
        writeFileSync(lockFilePath, `${JSON.stringify({ pid: 999_999 })}\n`);
        const [first, second] = await Promise.all([
          helperLock(lockFilePath),
          helperLock(lockFilePath),
        ]);
        const winners = [first, second].filter((result) => result.ok);
        const losers = [first, second].filter((result) => !result.ok);
        expect(winners.length).toBe(1);
        expect(losers.length).toBe(1);
        if (losers[0] && !losers[0].ok) {
          expect(losers[0].reason).toBe(
            "Helper lock is already held by another login run.",
          );
        }
        for (const winner of winners) {
          if (winner.ok) await winner.value.release();
        }
      }

      writeFileSync(lockFilePath, `${JSON.stringify({ pid: process.pid })}\n`);
      expect(await helperLock(lockFilePath)).toEqual({
        ok: false,
        reason: "Helper lock is already held by another login run.",
      });
      rmSync(lockFilePath, { force: true });

      const targetPath = join(root, "target.txt");
      writeFileSync(targetPath, `${JSON.stringify({ pid: 999_999 })}\n`);
      symlinkSync(targetPath, lockFilePath);
      expect(await helperLock(lockFilePath)).toEqual({
        ok: false,
        reason: "Helper lock is already held by another login run.",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cleans lock and ephemeral directory and emits stderr before repeat-signal exit", async () => {
    const root = testFolder("repeat-signal-cleanup-");
    try {
      const { configPath, lockFilePath } = createStateFixture(root);
      const ephemeralDir = join(root, "ephemeral-active");
      mkdirSync(ephemeralDir, { recursive: true, mode: 0o700 });
      const stderrLines: string[] = [];
      let triggerSignal: ((signal: HelperSignal) => void) | undefined;
      let lockPresentOnRepeat = true;
      let ephemeralPresentOnRepeat = true;
      let stderrCountOnRepeat = 0;

      const exitCode = await runLoginHelper(
        ["--login"],
        createTestHost(root, configPath, stderrLines, {
          loadLoginCredentials: credentialLoader({
            [passwordEnvVar]: "repeat-signal-secret",
          }),
          registerSignals: (handler) => {
            triggerSignal = handler;
            return { dispose: () => undefined };
          },
          onRepeatSignal: () => {
            lockPresentOnRepeat = existsSync(lockFilePath);
            ephemeralPresentOnRepeat = existsSync(ephemeralDir);
            stderrCountOnRepeat = stderrLines.length;
          },
          browserRunner: ({ signal, registerSyncCleanup }) =>
            new Promise((resolve) => {
              registerSyncCleanup?.(() => {
                rmSync(ephemeralDir, { recursive: true, force: true });
              });
              signal.addEventListener(
                "abort",
                () => {
                  triggerSignal?.("SIGTERM");
                  resolve({ kind: "timeout", detail: "Aborted by SIGTERM." });
                },
                { once: true },
              );
              triggerSignal?.("SIGTERM");
            }),
        }),
      );

      expect(exitCode, stderrLines.join("")).toBe(143);
      expect(lockPresentOnRepeat).toBe(false);
      expect(ephemeralPresentOnRepeat).toBe(false);
      expect(stderrCountOnRepeat).toBe(1);
      expect(stderrLines.length).toBe(1);
      expect(stderrLines[0]).not.toContain("repeat-signal-secret");
      expect(JSON.parse(stderrLines[0] ?? "{}")).toMatchObject({
        outcome: "timeout",
        code: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses with timeout on budget expiry and surfaces failed circuit breaker persistence", async () => {
    const root = testFolder("timeout-and-breaker-");
    try {
      const { configPath, circuitBreakerPath } = createStateFixture(root);
      const rawConfigText = readFileSync(configPath, "utf8");
      rewriteConfig(
        configPath,
        rawConfigText.replace(
          '"timeoutMilliseconds": 15000',
          '"timeoutMilliseconds": 1000',
        ),
      );

      const stderrLines: string[] = [];
      const timeoutCode = await runLoginHelper(
        ["--login"],
        createTestHost(root, configPath, stderrLines, {
          browserRunner: ({ signal }) =>
            new Promise((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  resolve({
                    kind: "timeout",
                    detail: "Portal login timed out.",
                  });
                },
                { once: true },
              );
            }),
        }),
      );

      expect(timeoutCode).toBe(75);
      expect(lastStderrRecord(stderrLines)).toMatchObject({
        outcome: "timeout",
        code: null,
      });
      expect(
        await readCircuitBreaker(circuitBreakerPath, fixedClock),
      ).toMatchObject({ kind: "open", cause: "timeout" });

      rewriteConfig(
        configPath,
        rawConfigText.replace(
          JSON.stringify(circuitBreakerPath),
          JSON.stringify(join(root, "missing-dir", "circuit.json")),
        ),
      );

      let browserCalledWithMissingDir = false;
      const missingDirCode = await runLoginHelper(
        ["--login"],
        createTestHost(root, configPath, stderrLines, {
          browserRunner: () => {
            browserCalledWithMissingDir = true;
            return Promise.resolve({ kind: "mfa-wall", detail: "MFA wall" });
          },
        }),
      );

      expect(browserCalledWithMissingDir).toBe(false);
      expect(missingDirCode, stderrLines.join("")).toBe(3);
      expect(lastStderrRecord(stderrLines)).toMatchObject({
        outcome: "circuit-open",
        code: "DOMAIN_COMPASS_LOGIN_CIRCUIT_OPEN",
      });

      const readOnlyDir = join(root, "ro-state");
      mkdirSync(readOnlyDir, { mode: 0o500 });
      chmodSync(readOnlyDir, 0o500);
      try {
        rewriteConfig(
          configPath,
          rawConfigText.replace(
            JSON.stringify(circuitBreakerPath),
            JSON.stringify(join(readOnlyDir, "circuit.json")),
          ),
        );

        const breakerWriteFailCode = await runLoginHelper(
          ["--login"],
          createTestHost(root, configPath, stderrLines, {
            browserRunner: () =>
              Promise.resolve({ kind: "mfa-wall", detail: "MFA wall" }),
          }),
        );

        expect(breakerWriteFailCode, stderrLines.join("")).toBe(3);
        const breakerFailRecord = lastStderrRecord(stderrLines);
        expect(readRuleEntry(breakerFailRecord, "outcome")).toBe(
          "config-refused",
        );
        expect(String(readRuleEntry(breakerFailRecord, "repair"))).toContain(
          "Circuit breaker state could not be persisted atomically.",
        );
      } finally {
        chmodSync(readOnlyDir, 0o700);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runProcessGroup terminates detached grandchild processes via process group kill", async () => {
    const root = testFolder("pgid-kill-");
    const scriptPath = join(root, "spawn-grandchild.sh");
    writeFileSync(scriptPath, "#!/bin/sh\nsleep 30 &\necho $!\nwait\n");
    chmodSync(scriptPath, 0o700);
    try {
      const result = await runProcessGroup({
        executable: scriptPath,
        args: [],
        env: processGroupEnvironment(),
        timeoutMilliseconds: 500,
        shutdownMilliseconds: 200,
        outputLimitBytes: 4_096,
        signal: new AbortController().signal,
      });
      expect(result.timedOut).toBe(true);
      expect(result.terminationConfirmed).toBe(true);
      const grandchildPid = Number(result.stdout.trim());
      expect(Number.isSafeInteger(grandchildPid)).toBe(true);
      expect(grandchildPid).toBeGreaterThan(0);
      let alive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch (error) {
        alive = Reflect.get(Object(error), "code") !== "ESRCH";
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
