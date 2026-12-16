import { rmSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { PreSubmitRefusal } from "./browser-login-selectors.ts";
import {
  checkBrowserOriginGuard,
  checkVisibleSelector,
  readBrowserLoginLocators,
} from "./browser-login-selectors.ts";
import type {
  BrowserOriginGuard,
  BrowserProcess,
  BrowserSession,
  BrowserSessionHost,
  BrowserSessionLoader,
} from "./browser-session.ts";
import {
  guardBrowserSession,
  readBrowserProcess,
  signalBrowserProcess,
  signalBrowserSession,
} from "./browser-session.ts";
import type { LoginCredentials } from "./credentials.ts";
import type { TimeoutMilliseconds } from "./rules.ts";
import { RedactedSession, redactedSecretText } from "./rules.ts";

const defaultShutdownMilliseconds = 1_000;
const tlsErrorMarkers = [
  "ERR_CERT_",
  "ERR_SSL_",
  "ERR_TLS_",
  "SSL_ERROR_",
  "CERT_",
];

export type BrowserLoginRefusal =
  | PreSubmitRefusal
  | { readonly kind: "credentials-rejected"; readonly detail: string }
  | { readonly kind: "tls-error"; readonly detail: string };

export type BrowserLoginOutcome =
  | { readonly kind: "minted"; readonly session: RedactedSession }
  | BrowserLoginRefusal
  | { readonly kind: "browser-error"; readonly detail: string };

type BrowserLoginRequest = {
  readonly credentials: LoginCredentials;
  readonly chromiumExecutablePath: string;
  readonly timeoutMilliseconds: TimeoutMilliseconds;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly spkiAllowlist?: readonly string[];
  readonly ephemeralRoot?: string;
  readonly shutdownMilliseconds?: number;
  readonly disableSandboxForTest?: boolean;
  readonly launchContext?: BrowserSessionLoader;
  readonly registerSyncCleanup?: (cleanup: () => void) => () => void;
};

export type BrowserLoginRunner = (
  request: BrowserLoginRequest,
) => Promise<BrowserLoginOutcome>;

function isTlsError(message: string): boolean {
  return tlsErrorMarkers.some((marker) => message.includes(marker));
}

function isTimeoutError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || error.message.includes("Timeout");
}

function cookieMatchesHost(
  cookieDomain: string,
  expectedHost: string,
): boolean {
  const normalizedDomain = cookieDomain.startsWith(".")
    ? cookieDomain.slice(1).toLowerCase()
    : cookieDomain.toLowerCase();
  const normalizedHost = expectedHost.toLowerCase();
  return (
    normalizedDomain === normalizedHost ||
    normalizedHost.endsWith(`.${normalizedDomain}`)
  );
}

type PageLoginFlowRequest = {
  readonly context: BrowserSession;
  readonly page: BrowserSessionHost;
  readonly credentials: LoginCredentials;
  readonly guard: BrowserOriginGuard;
  readonly timeout: TimeoutMilliseconds;
  readonly now: () => number;
  readonly signal: AbortSignal;
};

type PostLoginPageCheck = Pick<
  PageLoginFlowRequest,
  "page" | "credentials" | "guard" | "signal"
>;

async function inspectPostLoginPage(
  check: PostLoginPageCheck,
): Promise<BrowserLoginOutcome | null> {
  const originFailure = checkBrowserOriginGuard({
    page: check.page,
    portalOrigin: check.credentials.portalOrigin,
    guard: check.guard,
    phase: "follow-up",
  });
  if (originFailure !== null) return originFailure;
  const refusalMarkers: readonly (readonly [string, BrowserLoginOutcome])[] = [
    [
      check.credentials.selectors.mfaMarker,
      { kind: "mfa-wall", detail: "Portal requested MFA verification." },
    ],
    [
      check.credentials.selectors.captchaMarker,
      {
        kind: "captcha-wall",
        detail: "Portal requested CAPTCHA verification.",
      },
    ],
    [
      check.credentials.selectors.errorMarker,
      {
        kind: "credentials-rejected",
        detail: "Portal rejected the supplied credentials.",
      },
    ],
    [
      check.credentials.selectors.passwordInput,
      {
        kind: "credentials-rejected",
        detail: "Password input remained visible after login submission.",
      },
    ],
  ];
  for (const [selector, refusal] of refusalMarkers) {
    const lookup = await checkVisibleSelector(
      check.page,
      selector,
      check.signal,
    );
    if (!lookup.ok) return lookup.refusal;
    if (lookup.visible) return refusal;
  }
  const postLoginVisible = await checkVisibleSelector(
    check.page,
    check.credentials.selectors.postLoginMarker,
    check.signal,
  );
  if (!postLoginVisible.ok) return postLoginVisible.refusal;
  if (!postLoginVisible.visible) {
    return {
      kind: "selector-drift",
      detail: "Expected post-login marker was absent after sign-in.",
    };
  }
  return null;
}

async function extractOriginSession(
  context: BrowserSession,
  credentials: LoginCredentials,
): Promise<BrowserLoginOutcome> {
  const originUrl = new URL(credentials.portalOrigin.value);
  const cookies = await context.cookies([credentials.portalOrigin.value]);
  const allowedCookies = cookies.filter((cookie) =>
    cookieMatchesHost(cookie.domain, originUrl.hostname),
  );
  if (allowedCookies.length === 0) {
    return {
      kind: "credentials-rejected",
      detail: "Portal did not mint any origin-scoped session cookies.",
    };
  }
  const headerValue = allowedCookies
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const parsed = RedactedSession.parse(headerValue);
  if (!parsed.ok) {
    return {
      kind: "browser-error",
      detail: "Minted session cookie failed validation.",
    };
  }
  return { kind: "minted", session: parsed.value };
}

async function runPageLoginFlow(
  flow: PageLoginFlowRequest,
): Promise<BrowserLoginOutcome> {
  const timeoutMilliseconds = flow.timeout.value;
  const deadline = flow.now() + timeoutMilliseconds;
  const allowedOrigin = flow.credentials.portalOrigin.value;
  const loginUrl = `${allowedOrigin}${flow.credentials.loginPath.value}`;
  await flow.page.goto(loginUrl, {
    waitUntil: "domcontentloaded",
    timeout: timeoutMilliseconds,
  });

  const lookup = await readBrowserLoginLocators({
    page: flow.page,
    credentials: flow.credentials,
    guard: flow.guard,
    deadline,
    timeout: flow.timeout,
    now: flow.now,
    signal: flow.signal,
  });
  if (!lookup.ok) return lookup.refusal;
  const formLocators = lookup.locators;

  if (flow.signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted before credential fill.",
    };
  }
  await formLocators.username.fill(flow.credentials.username, {
    timeout: timeoutMilliseconds,
  });
  if (flow.signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted before password fill.",
    };
  }
  await formLocators.password.fill(flow.credentials.password.reveal(), {
    timeout: timeoutMilliseconds,
  });
  if (flow.signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted before login submission.",
    };
  }

  await formLocators.submit.click({ timeout: timeoutMilliseconds });
  if (flow.signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted after login submission.",
    };
  }
  await flow.page
    .waitForLoadState("networkidle", { timeout: timeoutMilliseconds })
    .catch(() => undefined);
  if (flow.signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted while waiting for login response.",
    };
  }

  const failure = await inspectPostLoginPage(flow);
  if (failure !== null) return failure;
  return await extractOriginSession(flow.context, flow.credentials);
}

function classifyBrowserError(
  error: unknown,
  signal: AbortSignal,
  secrets: readonly string[],
): BrowserLoginOutcome {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = redactedSecretText(rawMessage, secrets);
  if (isTlsError(safeMessage))
    return { kind: "tls-error", detail: "Portal TLS verification failed." };
  if (isTimeoutError(error, signal))
    return { kind: "timeout", detail: "Portal login timed out or aborted." };
  return { kind: "browser-error", detail: safeMessage };
}

function buildLaunchArgs(spkiAllowlist?: readonly string[]): string[] {
  const base = ["--no-first-run", "--no-default-browser-check"];
  if (spkiAllowlist === undefined || spkiAllowlist.length === 0) return base;
  return [
    ...base,
    `--ignore-certificate-errors-spki-list=${spkiAllowlist.join(",")}`,
  ];
}

export async function runPlaywrightLogin(
  request: BrowserLoginRequest,
): Promise<BrowserLoginOutcome> {
  const secrets = [request.credentials.password.reveal()];
  const shutdownMilliseconds =
    request.shutdownMilliseconds ?? defaultShutdownMilliseconds;
  const ephemeralDir = await mkdtemp(
    join(request.ephemeralRoot ?? tmpdir(), "cpw-"),
  );
  await chmod(ephemeralDir, 0o700);

  let context: BrowserSession | undefined;
  let browserProcess: BrowserProcess | null = null;
  const unregisterCleanup = request.registerSyncCleanup?.(() => {
    signalBrowserProcess(browserProcess, "SIGKILL");
    rmSync(ephemeralDir, { recursive: true, force: true });
  });
  const onAbort = (): void => {
    if (context !== undefined)
      void signalBrowserSession(context, browserProcess, shutdownMilliseconds);
  };
  request.signal.addEventListener("abort", onAbort, { once: true });

  try {
    if (request.signal.aborted)
      return {
        kind: "timeout",
        detail: "Login aborted before browser launch.",
      };

    const launchContext: BrowserSessionLoader =
      request.launchContext ??
      ((userDataDir, options) =>
        chromium.launchPersistentContext(userDataDir, options));
    context = await launchContext(ephemeralDir, {
      executablePath: request.chromiumExecutablePath,
      headless: true,
      chromiumSandbox: !(
        request.disableSandboxForTest === true && process.platform === "linux"
      ),
      ignoreHTTPSErrors: false,
      serviceWorkers: "block",
      env: {
        PATH: `${join("/", "usr", "bin")}:${join("/", "bin")}`,
        HOME: ephemeralDir,
        TMPDIR: ephemeralDir,
      },
      args: buildLaunchArgs(request.spkiAllowlist),
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      timeout: request.timeoutMilliseconds.value,
    });
    browserProcess = readBrowserProcess(context);

    if (request.signal.aborted) {
      return {
        kind: "timeout",
        detail: "Login aborted during browser launch.",
      };
    }

    const page = context.pages()[0] ?? (await context.newPage());
    const guard: BrowserOriginGuard = {
      blockedCrossOrigin: null,
      blockedCrossOriginPost: null,
    };
    await guardBrowserSession(
      context,
      page,
      request.credentials.portalOrigin.value,
      guard,
    );
    return await runPageLoginFlow({
      context,
      page,
      credentials: request.credentials,
      guard,
      timeout: request.timeoutMilliseconds,
      now: request.now ?? Date.now,
      signal: request.signal,
    });
  } catch (error) {
    return classifyBrowserError(error, request.signal, secrets);
  } finally {
    request.signal.removeEventListener("abort", onAbort);
    if (context !== undefined) {
      await signalBrowserSession(context, browserProcess, shutdownMilliseconds);
    }
    await rm(ephemeralDir, { recursive: true, force: true });
    unregisterCleanup?.();
  }
}
