import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReadAcl } from "../src/root-config.ts";
import { readRootLoginConfig } from "../src/root-config.ts";
import { testFolder } from "./support/test-folder.ts";

const readOnlyAcl: ReadAcl = () =>
  Promise.resolve({
    ok: true,
    value: [
      { principal: "user:owner", action: "allow", permissions: ["read"] },
    ],
  });

const baseSelectors = {
  usernameInput: "#username",
  passwordInput: "#password",
  submitButton: "#submit",
  postLoginMarker: "#portal-home",
  mfaMarker: "#mfa-challenge",
  captchaMarker: "#captcha-challenge",
  errorMarker: "#login-error",
};

function currentUid(): number {
  return process.getuid ? process.getuid() : 0;
}

function writeConfigWithSelectors(
  root: string,
  selectors: Record<string, unknown>,
): string {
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
    portalOrigin: "https://portal.example",
    loginPath: "/login",
    username: "user@portal.example",
    chromiumExecutablePath: chromiumPath,
    lockFilePath: join(stateDir, "helper.lock"),
    circuitBreakerPath: join(stateDir, "circuit.json"),
    timeoutMilliseconds: 15_000,
    selectors,
  };
  writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`);
  chmodSync(configPath, 0o400);
  return configPath;
}

function readConfig(configPath: string, root: string) {
  return readRootLoginConfig({
    configPath,
    expectedUid: currentUid(),
    rootChainBoundary: root,
    readAcl: readOnlyAcl,
    signal: new AbortController().signal,
  });
}

describe("Root login config alternateSignInButton selector", () => {
  test("omits alternateSignInButton key when absent from selectors", async () => {
    const root = testFolder("selector-omitted-");
    try {
      const configPath = writeConfigWithSelectors(root, { ...baseSelectors });
      const parsed = await readConfig(configPath, root);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(
        Object.prototype.hasOwnProperty.call(
          parsed.value.selectors,
          "alternateSignInButton",
        ),
      ).toBe(false);
      expect(parsed.value.selectors.alternateSignInButton).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("accepts and trims valid alternateSignInButton selector", async () => {
    const root = testFolder("selector-valid-");
    try {
      const configPath = writeConfigWithSelectors(root, {
        ...baseSelectors,
        alternateSignInButton: "  input.alt-signin  ",
      });
      const parsed = await readConfig(configPath, root);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.value.selectors.alternateSignInButton).toBe(
        "input.alt-signin",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["tab whitespace", "\t"],
    ["newline whitespace", "\n"],
    ["embedded nul control character", "input.alt\u0000signin"],
    ["embedded newline control character", "input.alt\nsignin"],
    ["trailing newline control character", "input.alt-signin\n"],
    ["delete control character", "input.alt\u007fsignin"],
    ["null value", null],
    ["number value", 42],
    ["boolean value", true],
    ["array value", ["input.alt-signin"]],
    ["object value", { selector: "input.alt-signin" }],
  ] as const)(
    "fails closed on invalid alternateSignInButton (%s)",
    async (_label, invalidValue) => {
      const root = testFolder("selector-invalid-");
      try {
        const configPath = writeConfigWithSelectors(root, {
          ...baseSelectors,
          alternateSignInButton: invalidValue,
        });
        const parsed = await readConfig(configPath, root);
        expect(parsed.ok).toBe(false);
        if (!parsed.ok) {
          expect(parsed.reason).toContain("selectors.alternateSignInButton");
          expect(parsed.reason).toContain("Repair:");
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
