import { rmSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type {
  BrowserOriginGuard,
  BrowserProcess,
  BrowserSession,
  BrowserSessionHost,
  BrowserSessionLoader,
} from "./browser-session.ts";
import {
  guardBrowserSession,
  readBrowserOrigin,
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
  | { readonly kind: "mfa-wall"; readonly detail: string }
  | { readonly kind: "captcha-wall"; readonly detail: string }
  | { readonly kind: "selector-drift"; readonly detail: string }
  | { readonly kind: "unexpected-origin"; readonly detail: string }
  | { readonly kind: "credentials-rejected"; readonly detail: string }
  | { readonly kind: "tls-error"; readonly detail: string }
  | { readonly kind: "timeout"; readonly detail: string };

export type BrowserLoginOutcome =
  | { readonly kind: "minted"; readonly session: RedactedSession }
  | BrowserLoginRefusal
  | { readonly kind: "browser-error"; readonly detail: string };

type BrowserLoginRequest = {
  readonly credentials: LoginCredentials;
  readonly chromiumExecutablePath: string;
  readonly timeoutMilliseconds: TimeoutMilliseconds;
  readonly signal: AbortSignal;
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

async function hasVisibleSelector(
  page: BrowserSessionHost,
  selector: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) {
    throw new Error("Login aborted while inspecting page selectors.");
  }
  const matches = page.locator(selector);
  let count: number;
  try {
    count = await matches.count();
  } catch (error) {
    if (signal.aborted) throw error;
    return false;
  }
  for (let index = 0; index < count; index += 1) {
    if (signal.aborted) {
      throw new Error("Login aborted while inspecting page selectors.");
    }
    try {
      if (await matches.nth(index).isVisible()) return true;
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  return false;
}

async function resolveFormActionOrigin(
  page: BrowserSessionHost,
  passwordSelector: string,
): Promise<string | null> {
  const formLocator = page.locator(`form:has(${passwordSelector})`).first();
  const formCount = await formLocator.count();
  const rawAction =
    formCount === 0 ? "" : ((await formLocator.getAttribute("action")) ?? "");
  try {
    const resolved = new URL(
      rawAction.length === 0 ? page.url() : rawAction,
      page.url(),
    );
    return resolved.origin;
  } catch {
    return null;
  }
}

async function inspectPostLoginPage(
  page: BrowserSessionHost,
  credentials: LoginCredentials,
  guard: BrowserOriginGuard,
  signal: AbortSignal,
): Promise<BrowserLoginOutcome | null> {
  const allowedOrigin = credentials.portalOrigin.value;
  if (guard.blockedCrossOriginPost !== null) {
    return {
      kind: "unexpected-origin",
      detail: `Blocked cross-origin POST to ${guard.blockedCrossOriginPost}.`,
    };
  }
  if (guard.blockedCrossOrigin !== null) {
    return {
      kind: "unexpected-origin",
      detail: `Blocked cross-origin navigation to ${guard.blockedCrossOrigin}.`,
    };
  }
  const currentOrigin = readBrowserOrigin(page.url());
  if (currentOrigin !== allowedOrigin) {
    return {
      kind: "unexpected-origin",
      detail: `Top-frame navigated to unexpected origin ${currentOrigin ?? "unknown"}.`,
    };
  }
  if (await hasVisibleSelector(page, credentials.selectors.mfaMarker, signal))
    return { kind: "mfa-wall", detail: "Portal requested MFA verification." };
  if (
    await hasVisibleSelector(page, credentials.selectors.captchaMarker, signal)
  )
    return {
      kind: "captcha-wall",
      detail: "Portal requested CAPTCHA verification.",
    };
  if (await hasVisibleSelector(page, credentials.selectors.errorMarker, signal))
    return {
      kind: "credentials-rejected",
      detail: "Portal rejected the supplied credentials.",
    };
  const passwordStillPresent = await hasVisibleSelector(
    page,
    credentials.selectors.passwordInput,
    signal,
  );
  if (passwordStillPresent) {
    return {
      kind: "credentials-rejected",
      detail: "Password input remained visible after login submission.",
    };
  }
  const postLoginVisible = await hasVisibleSelector(
    page,
    credentials.selectors.postLoginMarker,
    signal,
  );
  if (!postLoginVisible) {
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
  context: BrowserSession,
  page: BrowserSessionHost,
  credentials: LoginCredentials,
  guard: BrowserOriginGuard,
  timeoutMilliseconds: number,
  signal: AbortSignal,
): Promise<BrowserLoginOutcome> {
  const allowedOrigin = credentials.portalOrigin.value;
  const loginUrl = `${allowedOrigin}${credentials.loginPath.value}`;
  await page.goto(loginUrl, {
    waitUntil: "domcontentloaded",
    timeout: timeoutMilliseconds,
  });

  if (readBrowserOrigin(page.url()) !== allowedOrigin) {
    return {
      kind: "unexpected-origin",
      detail: "Initial login page redirected outside the Portal origin.",
    };
  }
  if (await hasVisibleSelector(page, credentials.selectors.mfaMarker, signal))
    return { kind: "mfa-wall", detail: "Portal displayed MFA before sign-in." };
  if (
    await hasVisibleSelector(page, credentials.selectors.captchaMarker, signal)
  )
    return {
      kind: "captcha-wall",
      detail: "Portal displayed CAPTCHA before sign-in.",
    };

  const hasUsername = await hasVisibleSelector(
    page,
    credentials.selectors.usernameInput,
    signal,
  );
  const hasPassword = await hasVisibleSelector(
    page,
    credentials.selectors.passwordInput,
    signal,
  );
  const hasSubmit = await hasVisibleSelector(
    page,
    credentials.selectors.submitButton,
    signal,
  );
  if (!hasUsername || !hasPassword || !hasSubmit) {
    return {
      kind: "selector-drift",
      detail: "Login form selectors were not found on the Portal login page.",
    };
  }

  const actionOrigin = await resolveFormActionOrigin(
    page,
    credentials.selectors.passwordInput,
  );
  if (actionOrigin !== allowedOrigin) {
    return {
      kind: "unexpected-origin",
      detail: `Login form action targets unexpected origin ${actionOrigin ?? "unknown"}.`,
    };
  }

  if (signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted before credential fill.",
    };
  }
  await page
    .locator(credentials.selectors.usernameInput)
    .first()
    .fill(credentials.username, { timeout: timeoutMilliseconds });
  if (signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted before password fill.",
    };
  }
  await page
    .locator(credentials.selectors.passwordInput)
    .first()
    .fill(credentials.password.reveal(), { timeout: timeoutMilliseconds });
  if (signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted before login submission.",
    };
  }

  await page
    .locator(credentials.selectors.submitButton)
    .first()
    .click({ timeout: timeoutMilliseconds });
  if (signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted after login submission.",
    };
  }
  await page
    .waitForLoadState("networkidle", { timeout: timeoutMilliseconds })
    .catch(() => undefined);
  if (signal.aborted) {
    return {
      kind: "timeout",
      detail: "Login aborted while waiting for login response.",
    };
  }

  const failure = await inspectPostLoginPage(page, credentials, guard, signal);
  if (failure !== null) return failure;
  return await extractOriginSession(context, credentials);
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
    return await runPageLoginFlow(
      context,
      page,
      request.credentials,
      guard,
      request.timeoutMilliseconds.value,
      request.signal,
    );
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
