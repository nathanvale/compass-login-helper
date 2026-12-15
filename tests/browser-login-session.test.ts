import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runPlaywrightLogin } from "../src/browser-login.ts";
import type { LoginCredentials } from "../src/credentials.ts";
import {
  LoginPath,
  PortalOrigin,
  RedactedPassword,
  TimeoutMilliseconds,
} from "../src/rules.ts";
import { testFolder } from "./support/test-folder.ts";

const fakeChromiumPath = join("/", "usr", "bin", "true");
const expectedMinimalPath = `${join("/", "usr", "bin")}:${join("/", "bin")}`;
const shellPath = join("/", "bin", "sh");

function createTestCredentials(): LoginCredentials {
  const origin = PortalOrigin.parse("https://school.compass.education");
  const loginPath = LoginPath.parse("/login");
  const password = RedactedPassword.parse("super-secret-password");
  if (!origin.ok || !loginPath.ok || !password.ok) {
    throw new Error("Failed to construct test credentials.");
  }
  return {
    portalOrigin: origin.value,
    loginPath: loginPath.value,
    username: "parent@school.edu",
    password: password.value,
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
}

function createTestTimeout(ms = 10_000): TimeoutMilliseconds {
  const parsed = TimeoutMilliseconds.parse(ms);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

type FakePageOptions = {
  readonly onFill?: () => void;
  readonly onClick?: () => void;
};

type FakeLocator = {
  first(): FakeLocator;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  getAttribute(name: string): Promise<string | null>;
  fill(value: string, options?: { readonly timeout?: number }): Promise<void>;
  click(options?: { readonly timeout?: number }): Promise<void>;
};

function createFakePage(options: FakePageOptions = {}) {
  let submitted = false;
  const makeLocator = (selector: string): FakeLocator => {
    const visibleMap: Readonly<Record<string, () => boolean>> = {
      "#username": () => !submitted,
      "#password": () => !submitted,
      "#submit": () => !submitted,
      "#portal-home": () => submitted,
      "#mfa-challenge": () => false,
      "#captcha-challenge": () => false,
      "#login-error": () => false,
    };
    const locator: FakeLocator = {
      first: () => locator,
      count: () => {
        if (selector.startsWith("form:has(")) return Promise.resolve(1);
        const checker = visibleMap[selector];
        return Promise.resolve(checker?.() ? 1 : 0);
      },
      isVisible: () => {
        const checker = visibleMap[selector];
        return Promise.resolve(checker?.() ?? false);
      },
      getAttribute: () => Promise.resolve("/login"),
      fill: () => {
        options.onFill?.();
        return Promise.resolve();
      },
      click: () => {
        submitted = true;
        options.onClick?.();
        return Promise.resolve();
      },
    };
    return locator;
  };

  return {
    url: () => "https://school.compass.education/login",
    goto: () => Promise.resolve(null),
    locator: makeLocator,
    waitForLoadState: () => Promise.resolve(),
    mainFrame: () => ({}),
  };
}

type FakeCookie = {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
};

function createFakeContext(
  page: ReturnType<typeof createFakePage>,
  cookies: readonly FakeCookie[],
  overrides: {
    readonly close?: () => Promise<void>;
    readonly browser?: () => unknown;
  } = {},
) {
  return {
    pages: () => [page],
    newPage: () => Promise.resolve(page),
    route: () => Promise.resolve(),
    unroute: () => Promise.resolve(),
    cookies: () => Promise.resolve([...cookies]),
    close: overrides.close ?? (() => Promise.resolve()),
    browser: overrides.browser ?? (() => null),
  };
}

describe("browser login hardening", () => {
  test("passes minimal isolated env without COMPASS_LOGIN_PASSWORD and blocks service workers", async () => {
    const ephemeralRoot = testFolder("pw-env-");
    const previousPassword = process.env.COMPASS_LOGIN_PASSWORD;
    process.env.COMPASS_LOGIN_PASSWORD = "ambient-secret-must-not-leak";
    try {
      let capturedServiceWorkers: string | undefined;
      let capturedEnv: Readonly<Record<string, string>> | undefined;
      const page = createFakePage();
      const fakeContext = createFakeContext(page, [
        {
          name: "cpsid_portal",
          value: "origin_only_token",
          domain: "school.compass.education",
        },
        {
          name: "tracker",
          value: "evil_third_party",
          domain: "evil.invalid",
        },
      ]);

      const outcome = await runPlaywrightLogin({
        credentials: createTestCredentials(),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTestTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: (_dir, options) => {
          capturedServiceWorkers = options.serviceWorkers;
          capturedEnv = options.env;
          return Promise.resolve(fakeContext);
        },
      });

      expect(outcome.kind).toBe("minted");
      if (outcome.kind === "minted") {
        expect(outcome.session.reveal()).toBe("cpsid_portal=origin_only_token");
        expect(outcome.session.reveal()).not.toContain("evil_third_party");
      }
      expect(capturedServiceWorkers).toBe("block");
      expect(capturedEnv).toBeDefined();
      expect(capturedEnv?.COMPASS_LOGIN_PASSWORD).toBeUndefined();
      expect(capturedEnv?.PATH).toBe(expectedMinimalPath);
      expect(capturedEnv?.HOME).toBeDefined();
      expect(capturedEnv?.TMPDIR).toBe(capturedEnv?.HOME);
      expect(readdirSync(ephemeralRoot)).toEqual([]);
    } finally {
      if (previousPassword === undefined) {
        delete process.env.COMPASS_LOGIN_PASSWORD;
      } else {
        process.env.COMPASS_LOGIN_PASSWORD = previousPassword;
      }
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });

  test("aborts cleanly when signal fires while launchPersistentContext is in flight", async () => {
    const ephemeralRoot = testFolder("pw-launch-abort-");
    try {
      const controller = new AbortController();
      let filled = false;
      let clicked = false;
      let closed = false;
      const page = createFakePage({
        onFill: () => {
          filled = true;
        },
        onClick: () => {
          clicked = true;
        },
      });
      const fakeContext = createFakeContext(
        page,
        [
          {
            name: "cpsid_portal",
            value: "should_not_mint",
            domain: "school.compass.education",
          },
        ],
        {
          close: () => {
            closed = true;
            return Promise.resolve();
          },
        },
      );

      const outcome = await runPlaywrightLogin({
        credentials: createTestCredentials(),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTestTimeout(),
        signal: controller.signal,
        ephemeralRoot,
        launchContext: async () => {
          controller.abort();
          await Promise.resolve();
          return fakeContext;
        },
      });

      expect(outcome).toEqual({
        kind: "timeout",
        detail: "Login aborted during browser launch.",
      });
      expect(filled).toBe(false);
      expect(clicked).toBe(false);
      expect(closed).toBe(true);
      expect(readdirSync(ephemeralRoot)).toEqual([]);
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });

  test("kills hung Chromium process group within shutdown grace and wipes ephemeral directory", async () => {
    const ephemeralRoot = testFolder("pw-hang-close-");
    const sleeper = spawn(shellPath, ["-c", "trap '' TERM; sleep 30"], {
      detached: true,
      stdio: "ignore",
    });
    try {
      const page = createFakePage();
      const fakeContext = createFakeContext(
        page,
        [
          {
            name: "cpsid_portal",
            value: "minted_before_hang",
            domain: "school.compass.education",
          },
        ],
        {
          close: () => new Promise<void>(() => undefined),
          browser: () => ({ process: () => sleeper }),
        },
      );

      const startedAt = Date.now();
      const outcome = await runPlaywrightLogin({
        credentials: createTestCredentials(),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTestTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        shutdownMilliseconds: 150,
        launchContext: () => Promise.resolve(fakeContext),
      });
      const elapsed = Date.now() - startedAt;

      expect(outcome.kind).toBe("minted");
      expect(elapsed).toBeLessThan(3_000);
      expect(readdirSync(ephemeralRoot)).toEqual([]);

      await new Promise<void>((resolve) => {
        if (sleeper.exitCode !== null || sleeper.signalCode !== null) {
          resolve();
          return;
        }
        sleeper.once("exit", () => resolve());
      });
      expect(sleeper.signalCode).toBe("SIGKILL");
    } finally {
      if (sleeper.pid !== undefined) {
        try {
          process.kill(-sleeper.pid, "SIGKILL");
        } catch {
          sleeper.kill("SIGKILL");
        }
      }
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  }, 5_000);
});
