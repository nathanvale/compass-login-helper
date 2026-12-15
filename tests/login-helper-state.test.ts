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

function currentUid(): number {
  return process.getuid ? process.getuid() : 0;
}

function createStateFixture(root: string): {
  readonly configPath: string;
  readonly lockFilePath: string;
  readonly circuitBreakerPath: string;
} {
  const etcDir = join(root, "etc");
  const binDir = join(root, "bin");
  const stateDir = join(root, "state");
  mkdirSync(etcDir, { recursive: true, mode: 0o700 });
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const chromiumPath = join(binDir, "chromium");
  writeFileSync(chromiumPath, "#!/bin/sh\nexit 0\n");
  chmodSync(chromiumPath, 0o500);
  const configPath = join(etcDir, "login.json");
  const lockFilePath = join(stateDir, "helper.lock");
  const circuitBreakerPath = join(stateDir, "circuit.json");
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

describe("lock, 1-failure circuit breaker, credentials seam, and signal handling", () => {
  test("serializes concurrent runs, trips breaker on 1 failure, fails closed on corrupt JSON, and resets", async () => {
    const root = testFolder("state-guard-");
    try {
      const uid = currentUid();
      const { configPath, lockFilePath, circuitBreakerPath } =
        createStateFixture(root);
      const stderrLines: string[] = [];

      const baseHost: HelperHost = {
        configPath,
        expectedUid: uid,
        rootChainBoundary: root,
        readAcl: readOnlyAcl,
        loadLoginCredentials: credentialLoader({
          [passwordEnvVar]: "top-secret-password-99",
        }),
        keychain: () => Promise.resolve({ ok: true, value: true }),
        clock: fixedClock,
        writeStderr: (line) => {
          stderrLines.push(line);
          return Promise.resolve();
        },
        browserRunner: () =>
          Promise.resolve({
            kind: "mfa-wall",
            detail: "MFA required for top-secret-password-99",
          }),
      };

      const held = await helperLock(lockFilePath);
      expect(held.ok).toBe(true);
      const contendedCode = await runLoginHelper(["--login"], baseHost);
      expect({ exitCode: contendedCode, stderr: stderrLines.at(-1) }).toEqual({
        exitCode: 3,
        stderr: stderrLines.at(-1),
      });
      expect(JSON.parse(stderrLines.at(-1) ?? "{}")).toMatchObject({
        outcome: "lock-held",
        code: null,
      });
      if (held.ok) await held.value.release();

      const firstFail = await runLoginHelper(["--login"], baseHost);
      const firstLine = stderrLines.at(-1) ?? "";
      expect({ exitCode: firstFail, stderr: firstLine }).toEqual({
        exitCode: 4,
        stderr: firstLine,
      });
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
      expect({ exitCode: secondRun, stderr: stderrLines.at(-1) }).toEqual({
        exitCode: 3,
        stderr: stderrLines.at(-1),
      });
      expect(browserCalledSecondTime).toBe(false);
      expect(JSON.parse(stderrLines.at(-1) ?? "{}")).toMatchObject({
        outcome: "circuit-open",
        code: "DOMAIN_COMPASS_LOGIN_CIRCUIT_OPEN",
      });

      writeFileSync(circuitBreakerPath, "{not valid json");
      const corruptState = await readCircuitBreaker(
        circuitBreakerPath,
        fixedClock,
      );
      expect(corruptState.kind).toBe("open");
      if (corruptState.kind === "open") {
        expect(corruptState.cause).toBe("corrupt-state");
      }

      const resetCode = await runLoginHelper(["--reset-circuit"], baseHost);
      expect({ exitCode: resetCode, stderr: stderrLines.at(-1) }).toEqual({
        exitCode: 0,
        stderr: stderrLines.at(-1),
      });
      const afterReset = await readCircuitBreaker(
        circuitBreakerPath,
        fixedClock,
      );
      expect(afterReset).toEqual({ kind: "closed" });

      await recordCircuitBreaker(circuitBreakerPath, { kind: "closed" });
      await runCircuitReset(circuitBreakerPath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("handles missing credentials cleanly and aborts on first signal / exits 128+sig on second", async () => {
    const root = testFolder("signals-");
    try {
      const uid = currentUid();
      const { configPath } = createStateFixture(root);
      const stderrLines: string[] = [];

      const missingCredCode = await runLoginHelper(["--login"], {
        configPath,
        expectedUid: uid,
        rootChainBoundary: root,
        readAcl: readOnlyAcl,
        loadLoginCredentials: credentialLoader({}),
        keychain: () => Promise.resolve({ ok: true, value: true }),
        clock: fixedClock,
        writeStderr: (line) => {
          stderrLines.push(line);
          return Promise.resolve();
        },
      });
      expect({ exitCode: missingCredCode, stderr: stderrLines.at(-1) }).toEqual(
        {
          exitCode: 3,
          stderr: stderrLines.at(-1),
        },
      );
      expect(JSON.parse(stderrLines.at(-1) ?? "{}")).toMatchObject({
        outcome: "credentials-unavailable",
      });

      let triggerSignal: ((signal: HelperSignal) => void) | undefined;
      const repeatCodes: number[] = [];
      const runCode = await runLoginHelper(["--login"], {
        configPath,
        expectedUid: uid,
        rootChainBoundary: root,
        readAcl: readOnlyAcl,
        loadLoginCredentials: credentialLoader({
          [passwordEnvVar]: "signal-pass",
        }),
        keychain: () => Promise.resolve({ ok: true, value: true }),
        clock: fixedClock,
        writeStderr: (line) => {
          stderrLines.push(line);
          return Promise.resolve();
        },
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
      });
      expect(repeatCodes).toEqual([130]);
      expect({ exitCode: runCode, stderr: stderrLines.at(-1) }).toEqual({
        exitCode: 130,
        stderr: stderrLines.at(-1),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("recovers stale lock from dead PID and refuses live PID or symlink lock", async () => {
    const root = testFolder("stale-lock-");
    try {
      const lockFilePath = join(root, "helper.lock");
      writeFileSync(lockFilePath, `${JSON.stringify({ pid: 999_999 })}\n`);
      const recovered = await helperLock(lockFilePath);
      expect(recovered.ok).toBe(true);
      if (recovered.ok) await recovered.value.release();

      writeFileSync(lockFilePath, `${JSON.stringify({ pid: process.pid })}\n`);
      const liveRefused = await helperLock(lockFilePath);
      expect(liveRefused).toEqual({
        ok: false,
        reason: "Helper lock is already held by another login run.",
      });
      rmSync(lockFilePath, { force: true });

      const targetPath = join(root, "target.txt");
      writeFileSync(targetPath, `${JSON.stringify({ pid: 999_999 })}\n`);
      symlinkSync(targetPath, lockFilePath);
      const symlinkRefused = await helperLock(lockFilePath);
      expect(symlinkRefused).toEqual({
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
      const uid = currentUid();
      const { configPath, lockFilePath } = createStateFixture(root);
      const ephemeralDir = join(root, "ephemeral-active");
      mkdirSync(ephemeralDir, { recursive: true, mode: 0o700 });
      const stderrLines: string[] = [];
      let triggerSignal: ((signal: HelperSignal) => void) | undefined;
      let lockPresentOnRepeat = true;
      let ephemeralPresentOnRepeat = true;
      let stderrCountOnRepeat = 0;

      const exitCode = await runLoginHelper(["--login"], {
        configPath,
        expectedUid: uid,
        rootChainBoundary: root,
        readAcl: readOnlyAcl,
        loadLoginCredentials: credentialLoader({
          [passwordEnvVar]: "repeat-signal-secret",
        }),
        keychain: () => Promise.resolve({ ok: true, value: true }),
        clock: fixedClock,
        writeStderr: (line) => {
          stderrLines.push(line);
          return Promise.resolve();
        },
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
      });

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
      const uid = currentUid();
      const { configPath, circuitBreakerPath } = createStateFixture(root);
      const rawConfigText = readFileSync(configPath, "utf8");
      chmodSync(configPath, 0o600);
      writeFileSync(
        configPath,
        rawConfigText.replace(
          '"timeoutMilliseconds": 15000',
          '"timeoutMilliseconds": 1000',
        ),
      );
      chmodSync(configPath, 0o400);

      const stderrLines: string[] = [];
      const timeoutCode = await runLoginHelper(["--login"], {
        configPath,
        expectedUid: uid,
        rootChainBoundary: root,
        readAcl: readOnlyAcl,
        loadLoginCredentials: credentialLoader({
          [passwordEnvVar]: "timeout-secret",
        }),
        keychain: () => Promise.resolve({ ok: true, value: true }),
        clock: fixedClock,
        writeStderr: (line) => {
          stderrLines.push(line);
          return Promise.resolve();
        },
        browserRunner: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                resolve({ kind: "timeout", detail: "Portal login timed out." });
              },
              { once: true },
            );
          }),
      });

      expect(timeoutCode).toBe(75);
      expect(JSON.parse(stderrLines.at(-1) ?? "{}")).toMatchObject({
        outcome: "timeout",
        code: null,
      });
      const breaker = await readCircuitBreaker(circuitBreakerPath, fixedClock);
      expect(breaker.kind).toBe("open");
      if (breaker.kind === "open") {
        expect(breaker.cause).toBe("timeout");
      }

      chmodSync(configPath, 0o600);
      writeFileSync(
        configPath,
        rawConfigText.replace(
          JSON.stringify(circuitBreakerPath),
          JSON.stringify(join(root, "missing-dir", "circuit.json")),
        ),
      );
      chmodSync(configPath, 0o400);

      const breakerWriteFailCode = await runLoginHelper(["--login"], {
        configPath,
        expectedUid: uid,
        rootChainBoundary: root,
        readAcl: readOnlyAcl,
        loadLoginCredentials: credentialLoader({
          [passwordEnvVar]: "breaker-secret",
        }),
        keychain: () => Promise.resolve({ ok: true, value: true }),
        clock: fixedClock,
        writeStderr: (line) => {
          stderrLines.push(line);
          return Promise.resolve();
        },
        browserRunner: () =>
          Promise.resolve({ kind: "mfa-wall", detail: "MFA wall" }),
      });

      expect(breakerWriteFailCode, stderrLines.join("")).toBe(3);
      const breakerFailRecord: unknown = JSON.parse(stderrLines.at(-1) ?? "{}");
      expect(readRuleEntry(breakerFailRecord, "outcome")).toBe(
        "config-refused",
      );
      expect(String(readRuleEntry(breakerFailRecord, "repair"))).toContain(
        "Circuit breaker state could not be persisted atomically.",
      );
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
