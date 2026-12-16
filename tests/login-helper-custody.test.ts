import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { securityKeychainAdapter } from "../src/keychain.ts";
import type { ReadAcl } from "../src/root-config.ts";
import {
  checkExecutableCustody,
  readRootLoginConfig,
  readRootLoginConfigPath,
} from "../src/root-config.ts";
import {
  IsoTimestamp,
  LoginPath,
  PortalOrigin,
  RedactedPassword,
  RedactedSession,
  TimeoutMilliseconds,
  redactedSecretText,
} from "../src/rules.ts";
import { testFolder } from "./support/test-folder.ts";

const defaultSelectors = {
  usernameInput: "#username",
  passwordInput: "#password",
  submitButton: "#submit",
  postLoginMarker: "#portal-home",
  mfaMarker: "#mfa-challenge",
  captchaMarker: "#captcha-challenge",
  errorMarker: "#login-error",
};

function aclWith(principal: string, permissions: readonly string[]): ReadAcl {
  return () =>
    Promise.resolve({
      ok: true,
      value: [{ principal, action: "allow", permissions }],
    });
}

const readOnlyAcl = aclWith("user:owner", ["read"]);

function currentUid(): number {
  return process.getuid ? process.getuid() : 0;
}

function writeScript(filePath: string, body: string): string {
  writeFileSync(filePath, body);
  chmodSync(filePath, 0o700);
  return filePath;
}

function writeValidConfig(root: string): {
  readonly configPath: string;
  readonly chromiumPath: string;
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
  const payload = {
    portalOrigin: "https://school.compass.education",
    loginPath: "/login.aspx",
    username: "parent@example.edu",
    chromiumExecutablePath: chromiumPath,
    lockFilePath: join(stateDir, "helper.lock"),
    circuitBreakerPath: join(stateDir, "circuit.json"),
    timeoutMilliseconds: 15_000,
    selectors: defaultSelectors,
  };
  writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`);
  chmodSync(configPath, 0o400);
  return { configPath, chromiumPath };
}

describe("branded types and secret redaction", () => {
  test("validates PortalOrigin, LoginPath, TimeoutMilliseconds, IsoTimestamp, and redacted wrappers", () => {
    const origin = PortalOrigin.parse("https://school.compass.education");
    expect(origin.ok).toBe(true);
    expect(PortalOrigin.parse("http://school.compass.education").ok).toBe(
      false,
    );
    expect(PortalOrigin.parse("https://school.compass.education/path").ok).toBe(
      false,
    );

    const loginPath = LoginPath.parse("/login.aspx");
    expect(loginPath.ok).toBe(true);
    expect(LoginPath.parse("//evil.example/login").ok).toBe(false);
    expect(LoginPath.parse("/../secret").ok).toBe(false);

    expect(TimeoutMilliseconds.parse(15_000).ok).toBe(true);
    expect(TimeoutMilliseconds.parse(500).ok).toBe(false);
    expect(TimeoutMilliseconds.parse(500_000).ok).toBe(false);

    expect(IsoTimestamp.parse("2026-12-15T10:00:00Z").ok).toBe(true);
    expect(IsoTimestamp.parse("not-a-timestamp").ok).toBe(false);

    const password = RedactedPassword.parse("super-secret-pass?");
    expect(password.ok).toBe(true);
    if (password.ok) {
      expect(String(password.value)).toBe("[REDACTED]");
      expect(JSON.stringify(password.value)).toBe('"[REDACTED]"');
      expect(inspect(password.value)).toBe("[REDACTED]");
    }

    const scrubbed = redactedSecretText(
      "failed with super-secret-pass? and super-secret-pass%3F",
      ["super-secret-pass?"],
    );
    expect(scrubbed).toBe("failed with [REDACTED] and [REDACTED]");
  });
});

function readConfigAt(
  configPath: string,
  root: string,
  overrides: Partial<Parameters<typeof readRootLoginConfig>[0]> = {},
) {
  return readRootLoginConfig({
    configPath,
    expectedUid: currentUid(),
    rootChainBoundary: root,
    readAcl: readOnlyAcl,
    signal: new AbortController().signal,
    ...overrides,
  });
}

describe("Root login config and executable custody guards", () => {
  test("resolves default or COMPASS_LOGIN_CONFIG_DIR path and fails closed on invalid overrides", () => {
    const etcRoot = join("/", "usr", "local", "etc");
    const defaultPath = join(etcRoot, "compass", "login.json");
    const exampleDir = join(etcRoot, "example.com", "compass");
    expect(readRootLoginConfigPath({})).toEqual({
      ok: true,
      value: defaultPath,
    });
    expect(
      readRootLoginConfigPath({ COMPASS_LOGIN_CONFIG_DIR: undefined }),
    ).toEqual({ ok: true, value: defaultPath });
    expect(
      readRootLoginConfigPath({ COMPASS_LOGIN_CONFIG_DIR: exampleDir }),
    ).toEqual({ ok: true, value: join(exampleDir, "login.json") });

    const invalidValues = [
      "",
      "   ",
      "./relative",
      `${etcRoot}/a/../b`,
      `${etcRoot}/compass\n`,
      `${etcRoot}/com\u0001pass`,
      `${etcRoot}/com\u007fpass`,
      `${etcRoot}/compass `,
      "/",
      `${etcRoot}/compass/`,
      `${etcRoot}/\uD800`,
      `${etcRoot}/com\ud800pass`,
    ];
    for (const rawDir of invalidValues) {
      expect(
        readRootLoginConfigPath({ COMPASS_LOGIN_CONFIG_DIR: rawDir }),
      ).toEqual({
        ok: false,
        reason:
          "COMPASS_LOGIN_CONFIG_DIR must be a canonical absolute directory path.",
      });
    }
  });

  test("accepts valid 0400 config with single read-only ACL and rejects distinct custody violations", async () => {
    const root = testFolder("custody-");
    try {
      const { configPath } = writeValidConfig(root);

      const valid = await readConfigAt(configPath, root, {
        expectedAclPrincipal: "user:owner",
      });
      expect(valid.ok).toBe(true);

      const symlinkPath = join(root, "etc", "link.json");
      symlinkSync(configPath, symlinkPath);
      expect(await readConfigAt(symlinkPath, root)).toEqual({
        ok: false,
        reason:
          "Root login config must not be a symbolic link (O_NOFOLLOW refused).",
      });

      const badModePath = join(root, "etc", "mode644.json");
      writeFileSync(badModePath, readFileSync(configPath));
      chmodSync(badModePath, 0o644);
      expect(await readConfigAt(badModePath, root)).toEqual({
        ok: false,
        reason: "Root login config must have exact file mode 0400.",
      });

      const writableAclResult = await readConfigAt(configPath, root, {
        readAcl: aclWith("user:owner", ["read", "write"]),
      });
      expect(writableAclResult).toEqual({
        ok: false,
        reason: "Root login config has a non-read or writable APFS ACL entry.",
      });

      const emptyAclResult = await readConfigAt(configPath, root, {
        expectedAclPrincipal: "user:owner",
        readAcl: () => Promise.resolve({ ok: true, value: [] }),
      });
      expect(emptyAclResult).toEqual({
        ok: false,
        reason:
          "Root login config APFS ACL must grant read only to user:owner.",
      });

      const everyoneAclResult = await readConfigAt(configPath, root, {
        expectedAclPrincipal: "user:owner",
        readAcl: aclWith("group:everyone", ["read"]),
      });
      expect(everyoneAclResult).toEqual({
        ok: false,
        reason:
          "Root login config APFS ACL must grant read only to user:owner.",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails closed on inherited or malformed APFS ACL output and invokes real ls -lde", async () => {
    const root = testFolder("custody-acl-");
    try {
      const uid = currentUid();
      const { configPath } = writeValidConfig(root);
      const signal = new AbortController().signal;

      const inheritedLs = writeScript(
        join(root, "ls-inherited.sh"),
        "#!/bin/sh\nprintf -- '-r--------+ 1 root wheel 123 Dec 15 10:00 %s\\n 0: user:alice inherited allow write\\n' \"$2\"\n",
      );
      const inheritedResult = await readRootLoginConfig({
        configPath,
        expectedUid: uid,
        rootChainBoundary: root,
        lsExecutable: inheritedLs,
        signal,
      });
      expect(inheritedResult).toEqual({
        ok: false,
        reason:
          "Unrecognized or inherited APFS ACL entry on Root login config.",
      });

      const malformedLs = writeScript(
        join(root, "ls-malformed.sh"),
        "#!/bin/sh\nprintf -- '-r--------+ 1 root wheel 123 Dec 15 10:00 %s\\n unexpected garbage acl line\\n' \"$2\"\n",
      );
      const malformedResult = await readRootLoginConfig({
        configPath,
        expectedUid: uid,
        rootChainBoundary: root,
        lsExecutable: malformedLs,
        signal,
      });
      expect(malformedResult).toEqual({
        ok: false,
        reason:
          "Unrecognized or inherited APFS ACL entry on Root login config.",
      });

      if (process.platform === "darwin") {
        const realLsResult = await readRootLoginConfig({
          configPath,
          expectedUid: uid,
          rootChainBoundary: root,
          signal,
        });
        expect(realLsResult.ok).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects non-root ancestor, writable ancestor, oversize config, and user-writable Chromium binary", async () => {
    const root = testFolder("custody-chain-");
    try {
      const uid = currentUid();
      const { configPath, chromiumPath } = writeValidConfig(root);

      const wrongUid = await readConfigAt(configPath, root, {
        expectedUid: uid + 1,
      });
      expect(wrongUid.ok).toBe(false);
      if (!wrongUid.ok) {
        expect(wrongUid.reason).toContain(
          "Root-chain ancestor directory is not owned by expected UID",
        );
      }

      const wrongFileUid = await readConfigAt(configPath, root, {
        expectedUid: uid + 1,
        statAncestor: () =>
          Promise.resolve({
            isDirectory: () => true,
            uid: uid + 1,
            mode: 0o700,
          }),
      });
      expect(wrongFileUid).toEqual({
        ok: false,
        reason: "Root login config is not owned by expected UID.",
      });

      const writableDir = join(root, "world-write");
      mkdirSync(writableDir, { mode: 0o777 });
      chmodSync(writableDir, 0o777);
      const nestedConfig = join(writableDir, "login.json");
      writeFileSync(nestedConfig, readFileSync(configPath));
      chmodSync(nestedConfig, 0o400);
      const writableAncestor = await readConfigAt(nestedConfig, root);
      expect(writableAncestor.ok).toBe(false);
      if (!writableAncestor.ok) {
        expect(writableAncestor.reason).toContain(
          "Root-chain ancestor directory is group- or world-writable",
        );
      }

      const hugeConfig = join(root, "etc", "huge.json");
      writeFileSync(hugeConfig, " ".repeat(70_000));
      chmodSync(hugeConfig, 0o400);
      expect(await readConfigAt(hugeConfig, root)).toEqual({
        ok: false,
        reason: "Root login config exceeds the 64 KiB size limit.",
      });

      expect(
        await checkExecutableCustody(chromiumPath, uid, {
          rootChainBoundary: root,
        }),
      ).toEqual({ ok: true, value: chromiumPath });

      chmodSync(chromiumPath, 0o755);
      expect(
        await checkExecutableCustody(chromiumPath, uid, {
          rootChainBoundary: root,
        }),
      ).toEqual({
        ok: false,
        reason: "Chromium executable must not be writable.",
      });

      expect(await readConfigAt(`${root}/etc/sub/../login.json`, root)).toEqual(
        {
          ok: false,
          reason: "Root login config path must be a canonical absolute path.",
        },
      );
      expect(await readConfigAt(`${root}/etc/./login.json`, root)).toEqual({
        ok: false,
        reason: "Root login config path must be a canonical absolute path.",
      });
      expect(
        await checkExecutableCustody(`${root}/bin/sub/../chromium`, uid, {
          rootChainBoundary: root,
        }),
      ).toEqual({
        ok: false,
        reason: "Chromium executable path must be a canonical absolute path.",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Keychain golden vector and bounded security -i adapter", () => {
  test("matches compass normative compass.session golden vector and enforces 4 KiB drain cap", async () => {
    const root = testFolder("keychain-");
    try {
      const origin = PortalOrigin.parse("https://school.compass.education");
      const session = RedactedSession.parse(
        "cpsid_golden=12345; ASP.NET_SessionId=abcd",
      );
      expect(origin.ok).toBe(true);
      expect(session.ok).toBe(true);
      if (!origin.ok || !session.ok) return;

      const expectedB64 =
        "b64:Y3BzaWRfZ29sZGVuPTEyMzQ1OyBBU1AuTkVUX1Nlc3Npb25JZD1hYmNk";
      const expectedLine = `add-generic-password -U -s "compass.session" -a "https://school.compass.education" -w "${expectedB64}"\n`;

      const capturedPath = join(root, "captured-stdin.txt");
      const fakeSecurity = writeScript(
        join(root, "fake-security.sh"),
        `#!/bin/sh\ncat > ${JSON.stringify(capturedPath)}\nexit 0\n`,
      );

      const writer = securityKeychainAdapter({
        executablePath: fakeSecurity,
      });
      const written = await writer(
        origin.value,
        session.value,
        new AbortController().signal,
      );
      expect(written).toEqual({ ok: true, value: true });
      expect(readFileSync(capturedPath, "utf8")).toBe(expectedLine);

      const paddedSession = RedactedSession.parse("cpsid=?>~?>?a");
      expect(paddedSession.ok).toBe(true);
      if (!paddedSession.ok) return;
      const paddedWritten = await writer(
        origin.value,
        paddedSession.value,
        new AbortController().signal,
      );
      expect(paddedWritten).toEqual({ ok: true, value: true });
      expect(readFileSync(capturedPath, "utf8")).toBe(
        'add-generic-password -U -s "compass.session" -a "https://school.compass.education" -w "b64:Y3BzaWQ9Pz5+Pz4/YQ=="\n',
      );

      const noisySecurity = writeScript(
        join(root, "noisy-security.sh"),
        "#!/bin/sh\ncat >/dev/null\nyes '0123456789abcdef' | head -n 400\nexit 0\n",
      );
      const noisyWriter = securityKeychainAdapter({
        executablePath: noisySecurity,
        outputLimitBytes: 4_096,
      });
      const truncated = await noisyWriter(
        origin.value,
        session.value,
        new AbortController().signal,
      );
      expect(truncated).toEqual({
        ok: false,
        reason: "Keychain command output exceeded the 4 KiB safety limit.",
      });

      const boundaryOrigin = PortalOrigin.parse(
        "https://x.school.compass.education",
      );
      const exact4095Session = RedactedSession.parse("a".repeat(3_000));
      const underLimitSession = RedactedSession.parse("a".repeat(2_997));
      expect(boundaryOrigin.ok).toBe(true);
      expect(exact4095Session.ok).toBe(true);
      expect(underLimitSession.ok).toBe(true);
      if (!boundaryOrigin.ok || !exact4095Session.ok || !underLimitSession.ok)
        return;

      const markerPath = join(root, "security-invoked.marker");
      const guardSecurity = writeScript(
        join(root, "guard-security.sh"),
        `#!/bin/sh\necho invoked > ${JSON.stringify(markerPath)}\ncat >/dev/null\nexit 0\n`,
      );
      const guardWriter = securityKeychainAdapter({
        executablePath: guardSecurity,
      });
      const refusedAt4095 = await guardWriter(
        boundaryOrigin.value,
        exact4095Session.value,
        new AbortController().signal,
      );
      expect(refusedAt4095).toEqual({
        ok: false,
        reason:
          "Keychain command exceeds macOS security -i 4095-byte line limit.",
      });
      expect(existsSync(markerPath)).toBe(false);

      const acceptedUnderLimit = await guardWriter(
        boundaryOrigin.value,
        underLimitSession.value,
        new AbortController().signal,
      );
      expect(acceptedUnderLimit).toEqual({ ok: true, value: true });
      expect(existsSync(markerPath)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
