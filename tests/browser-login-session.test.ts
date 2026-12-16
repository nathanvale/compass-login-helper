import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runPlaywrightLogin } from "../src/browser-login.ts";
import type { BrowserSessionLocator } from "../src/browser-session.ts";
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
  readonly onWaitForLoadState?: () => void;
  readonly selectorVisibility?: Readonly<
    Record<string, (submitted: boolean) => readonly boolean[]>
  >;
};

type FakeEvaluatedElement = Parameters<
  Parameters<BrowserSessionLocator["evaluate"]>[0]
>[0];

function createFakeElement(
  action: string,
  baseURI: string,
): FakeEvaluatedElement {
  const form = {
    getAttribute: (name: string) => (name === "action" ? action : null),
  };
  return {
    ownerDocument: { baseURI, URL: baseURI },
    form,
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: (selector: string) => (selector === "form" ? form : null),
  };
}

function createFakePage(options: FakePageOptions = {}) {
  let submitted = false;
  const pageUrl = "https://school.compass.education/login";
  const defaultMatches = (selector: string): readonly boolean[] => {
    const custom = options.selectorVisibility?.[selector];
    if (custom !== undefined) return custom(submitted);
    const visibleMap: Readonly<Record<string, () => boolean>> = {
      "#username": () => !submitted,
      "#password": () => !submitted,
      "#submit": () => !submitted,
      "#portal-home": () => submitted,
      "#mfa-challenge": () => false,
      "#captcha-challenge": () => false,
      "#login-error": () => false,
    };
    const checker = visibleMap[selector];
    return checker?.() ? [true] : [];
  };
  const makeLocator = (selector: string, index = 0): BrowserSessionLocator => {
    const locator: BrowserSessionLocator = {
      nth: (nthIndex: number) => makeLocator(selector, nthIndex),
      count: () => Promise.resolve(defaultMatches(selector).length),
      isVisible: () => {
        const items = defaultMatches(selector);
        return Promise.resolve(items[index] ?? false);
      },
      evaluate: <Result>(
        pageFunction: (element: FakeEvaluatedElement) => Result,
      ): Promise<Result> =>
        Promise.resolve(pageFunction(createFakeElement("/login", pageUrl))),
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
    url: () => pageUrl,
    goto: () => Promise.resolve(null),
    locator: (selector: string) => makeLocator(selector),
    waitForLoadState: () => {
      options.onWaitForLoadState?.();
      return Promise.resolve();
    },
    mainFrame: () => ({}),
  };
}

type FakeWebSocketRoute = {
  url(): string;
  close(options?: {
    readonly code?: number;
    readonly reason?: string;
  }): Promise<void>;
  connectToServer(): unknown;
};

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
    readonly routeWebSocket?: (
      url: string,
      handler: (ws: FakeWebSocketRoute) => Promise<void> | void,
    ) => Promise<void>;
  } = {},
) {
  return {
    pages: () => [page],
    newPage: () => Promise.resolve(page),
    route: () => Promise.resolve(),
    ...(overrides.routeWebSocket === undefined
      ? {}
      : { routeWebSocket: overrides.routeWebSocket }),
    cookies: () => Promise.resolve([...cookies]),
    close: overrides.close ?? (() => Promise.resolve()),
    browser: overrides.browser ?? (() => null),
  };
}

async function runCloseEscalationCase(
  prefix: string,
  close: () => Promise<void>,
): Promise<void> {
  const ephemeralRoot = testFolder(prefix);
  const sleeper = spawn(
    shellPath,
    ["-c", "trap '' TERM; echo ready; sleep 30"],
    {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  try {
    await new Promise<void>((resolve) => {
      sleeper.stdout.once("data", () => resolve());
    });
    const page = createFakePage();
    const fakeContext = createFakeContext(
      page,
      [
        {
          name: "cpsid_portal",
          value: "minted_before_escalation",
          domain: "school.compass.education",
        },
      ],
      {
        close,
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
    expect(outcome.kind).toBe("minted");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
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
}

describe("browser login hardening", () => {
  test("passes minimal isolated env without COMPASS_LOGIN_PASSWORD and blocks service workers", async () => {
    const ephemeralRoot = testFolder("pw-env-");
    const previousPassword = process.env.COMPASS_LOGIN_PASSWORD;
    process.env.COMPASS_LOGIN_PASSWORD = "ambient-secret-must-not-leak";
    try {
      let capturedServiceWorkers: string | undefined;
      let capturedChromiumSandbox: boolean | undefined;
      let capturedEnv: Readonly<Record<string, string>> | undefined;
      const callOrder: string[] = [];
      const page = createFakePage({
        onClick: () => {
          callOrder.push("click");
        },
        onWaitForLoadState: () => {
          callOrder.push("waitForLoadState");
        },
      });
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
          capturedChromiumSandbox = options.chromiumSandbox;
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
      expect(capturedChromiumSandbox).toBe(true);
      expect(callOrder).toEqual(["click", "waitForLoadState"]);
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
    await runCloseEscalationCase(
      "pw-hang-close-",
      () => new Promise<void>(() => undefined),
    );
  }, 5_000);

  test("escalates to SIGKILL when context.close() rejects while process stays alive", async () => {
    await runCloseEscalationCase("pw-reject-close-", () =>
      Promise.reject(new Error("CDP connection lost")),
    );
  }, 5_000);

  test("blocks cross-origin WebSockets with unexpected-origin and allows same-origin wss", async () => {
    const ephemeralRoot = testFolder("pw-ws-guard-");
    try {
      let wsHandler:
        | ((ws: FakeWebSocketRoute) => Promise<void> | void)
        | undefined;
      const closedCalls: {
        readonly code?: number;
        readonly reason?: string;
      }[] = [];
      let connectedSameOrigin = false;
      let connectedCrossOrigin = false;

      const page = createFakePage({
        onClick: () => {
          void wsHandler?.({
            url: () => "wss://school.compass.education/hub",
            close: (opts) => {
              closedCalls.push(opts ?? {});
              return Promise.resolve();
            },
            connectToServer: () => {
              connectedSameOrigin = true;
              return undefined;
            },
          });
          void wsHandler?.({
            url: () => "wss://evil.invalid/steal",
            close: (opts) => {
              closedCalls.push(opts ?? {});
              return Promise.resolve();
            },
            connectToServer: () => {
              connectedCrossOrigin = true;
              return undefined;
            },
          });
        },
      });
      const fakeContext = createFakeContext(
        page,
        [
          {
            name: "cpsid_portal",
            value: "should_not_mint_after_ws",
            domain: "school.compass.education",
          },
        ],
        {
          routeWebSocket: (_pattern, handler) => {
            wsHandler = handler;
            return Promise.resolve();
          },
        },
      );

      const outcome = await runPlaywrightLogin({
        credentials: createTestCredentials(),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTestTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: () => Promise.resolve(fakeContext),
      });

      expect(connectedSameOrigin).toBe(true);
      expect(connectedCrossOrigin).toBe(false);
      expect(closedCalls).toEqual([
        { code: 1008, reason: "Cross-origin WebSocket blocked" },
      ]);
      expect(outcome).toEqual({
        kind: "unexpected-origin",
        detail: "Blocked cross-origin navigation to wss://evil.invalid.",
      });
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });

  test("detects visible MFA challenge marker even when an earlier match is hidden", async () => {
    const ephemeralRoot = testFolder("pw-multi-mfa-");
    try {
      const page = createFakePage({
        selectorVisibility: {
          "#mfa-challenge": (submitted) => (submitted ? [false, true] : []),
        },
      });
      const fakeContext = createFakeContext(page, [
        {
          name: "cpsid_portal",
          value: "should_not_mint_mfa",
          domain: "school.compass.education",
        },
      ]);

      const outcome = await runPlaywrightLogin({
        credentials: createTestCredentials(),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTestTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: () => Promise.resolve(fakeContext),
      });

      expect(outcome).toEqual({
        kind: "mfa-wall",
        detail: "Portal requested MFA verification.",
      });
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });
});
