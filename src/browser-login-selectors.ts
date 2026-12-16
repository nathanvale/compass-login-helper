import { setTimeout as waitMilliseconds } from "node:timers/promises";
import type {
  BrowserOriginGuard,
  BrowserSessionHost,
  BrowserSessionLocator,
} from "./browser-session.ts";
import { readBrowserOrigin } from "./browser-session.ts";
import type { LoginCredentials } from "./credentials.ts";

type PreSubmitRefusal =
  | { readonly kind: "mfa-wall"; readonly detail: string }
  | { readonly kind: "captcha-wall"; readonly detail: string }
  | { readonly kind: "selector-drift"; readonly detail: string }
  | { readonly kind: "unexpected-origin"; readonly detail: string }
  | { readonly kind: "timeout"; readonly detail: string };

type BrowserLoginLocators = {
  readonly username: BrowserSessionLocator;
  readonly password: BrowserSessionLocator;
  readonly submit: BrowserSessionLocator;
};

type LoginLocatorLookup =
  | { readonly ok: true; readonly locators: BrowserLoginLocators }
  | { readonly ok: false; readonly refusal: PreSubmitRefusal };

function resolveTargetOrigin(
  rawTarget: string,
  baseUrl: string,
): string | null {
  const trimmed = rawTarget.trim();
  try {
    const resolved = new URL(trimmed.length === 0 ? baseUrl : trimmed, baseUrl);
    return resolved.origin;
  } catch {
    return null;
  }
}

export async function readVisibleBrowserLocator(
  page: BrowserSessionHost,
  selector: string,
  signal: AbortSignal,
): Promise<BrowserSessionLocator | null> {
  if (signal.aborted) {
    throw new Error("Login aborted while inspecting page selectors.");
  }
  const matches = page.locator(selector);
  let count: number;
  try {
    count = await matches.count();
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
  for (let index = 0; index < count; index += 1) {
    if (signal.aborted) {
      throw new Error("Login aborted while inspecting page selectors.");
    }
    const candidate = matches.nth(index);
    try {
      if (await candidate.isVisible()) return candidate;
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  return null;
}

async function hasVisibleSelector(
  page: BrowserSessionHost,
  selector: string,
  signal: AbortSignal,
): Promise<boolean> {
  return (await readVisibleBrowserLocator(page, selector, signal)) !== null;
}

async function readFormActionOrigin(
  page: BrowserSessionHost,
  containedSelector: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) {
    throw new Error("Login aborted while inspecting form action.");
  }
  const formSelector = `form:has(${containedSelector})`;
  const forms = page.locator(formSelector);
  const formCount = await forms.count();
  if (formCount === 0) return resolveTargetOrigin("", page.url());
  const targetForm =
    formCount > 1
      ? ((await readVisibleBrowserLocator(page, formSelector, signal)) ??
        forms.first())
      : forms.first();
  const rawAction = (await targetForm.getAttribute("action")) ?? "";
  return resolveTargetOrigin(rawAction, page.url());
}

async function readSubmitTargetOrigin(
  page: BrowserSessionHost,
  submitLocator: BrowserSessionLocator,
  selector: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) {
    throw new Error("Login aborted while inspecting submit target.");
  }
  const rawFormAction = (await submitLocator.getAttribute("formaction")) ?? "";
  if (rawFormAction.trim().length > 0) {
    return resolveTargetOrigin(rawFormAction, page.url());
  }
  return await readFormActionOrigin(page, selector, signal);
}

export function checkBrowserOriginGuard(
  page: BrowserSessionHost,
  allowedOrigin: string,
  guard: BrowserOriginGuard,
  initial: boolean,
): PreSubmitRefusal | null {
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
      detail: initial
        ? "Initial login page redirected outside the Portal origin."
        : `Top-frame navigated to unexpected origin ${currentOrigin ?? "unknown"}.`,
    };
  }
  return null;
}

async function checkPreLoginWalls(
  page: BrowserSessionHost,
  credentials: LoginCredentials,
  guard: BrowserOriginGuard,
  signal: AbortSignal,
  initial: boolean,
): Promise<PreSubmitRefusal | null> {
  const originFailure = checkBrowserOriginGuard(
    page,
    credentials.portalOrigin.value,
    guard,
    initial,
  );
  if (originFailure !== null) return originFailure;
  if (await hasVisibleSelector(page, credentials.selectors.mfaMarker, signal))
    return { kind: "mfa-wall", detail: "Portal displayed MFA before sign-in." };
  if (
    await hasVisibleSelector(page, credentials.selectors.captchaMarker, signal)
  )
    return {
      kind: "captcha-wall",
      detail: "Portal displayed CAPTCHA before sign-in.",
    };
  return null;
}

async function findLoginFormLocators(
  page: BrowserSessionHost,
  selectors: LoginCredentials["selectors"],
  signal: AbortSignal,
): Promise<BrowserLoginLocators | null> {
  const username = await readVisibleBrowserLocator(
    page,
    selectors.usernameInput,
    signal,
  );
  if (username === null) return null;
  const password = await readVisibleBrowserLocator(
    page,
    selectors.passwordInput,
    signal,
  );
  if (password === null) return null;
  const submit = await readVisibleBrowserLocator(
    page,
    selectors.submitButton,
    signal,
  );
  if (submit === null) return null;
  return { username, password, submit };
}

const transitionAborted: LoginLocatorLookup = {
  ok: false,
  refusal: {
    kind: "timeout",
    detail: "Login aborted while waiting for alternate sign-in form.",
  },
};

async function pollAlternateSignInStep(
  page: BrowserSessionHost,
  credentials: LoginCredentials,
  guard: BrowserOriginGuard,
  signal: AbortSignal,
): Promise<LoginLocatorLookup | null> {
  if (signal.aborted) return transitionAborted;
  const wall = await checkPreLoginWalls(
    page,
    credentials,
    guard,
    signal,
    false,
  );
  if (wall !== null) return { ok: false, refusal: wall };
  const locators = await findLoginFormLocators(
    page,
    credentials.selectors,
    signal,
  );
  return locators === null ? null : { ok: true, locators };
}

async function pauseTransitionStep(
  remainingMilliseconds: number,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await waitMilliseconds(Math.min(50, remainingMilliseconds), undefined, {
      signal,
    });
    return true;
  } catch (error) {
    if (signal.aborted) return false;
    throw error;
  }
}

async function waitForAlternateSignInForm(
  page: BrowserSessionHost,
  credentials: LoginCredentials,
  guard: BrowserOriginGuard,
  deadline: number,
  timeoutMilliseconds: number,
  signal: AbortSignal,
): Promise<LoginLocatorLookup> {
  const remainingBudget = Math.max(0, deadline - Date.now());
  const waitDeadline =
    Date.now() + Math.min(timeoutMilliseconds, remainingBudget);
  for (;;) {
    const step = await pollAlternateSignInStep(
      page,
      credentials,
      guard,
      signal,
    );
    if (step !== null) return step;
    const remaining = waitDeadline - Date.now();
    if (remaining <= 0) break;
    if (!(await pauseTransitionStep(remaining, signal))) {
      return transitionAborted;
    }
  }
  const finalStep = await pollAlternateSignInStep(
    page,
    credentials,
    guard,
    signal,
  );
  if (finalStep !== null) return finalStep;
  return {
    ok: false,
    refusal: {
      kind: "selector-drift",
      detail:
        "Login form selectors were not found after clicking alternate sign-in.",
    },
  };
}

async function openAlternateSignInForm(
  page: BrowserSessionHost,
  credentials: LoginCredentials,
  guard: BrowserOriginGuard,
  deadline: number,
  timeoutMilliseconds: number,
  signal: AbortSignal,
): Promise<LoginLocatorLookup> {
  const alternateSelector = credentials.selectors.alternateSignInButton;
  if (alternateSelector === undefined) {
    return {
      ok: false,
      refusal: {
        kind: "selector-drift",
        detail: "Login form selectors were not found on the Portal login page.",
      },
    };
  }
  const alternateButton = await readVisibleBrowserLocator(
    page,
    alternateSelector,
    signal,
  );
  if (alternateButton === null) {
    return {
      ok: false,
      refusal: {
        kind: "selector-drift",
        detail: "Login form selectors were not found on the Portal login page.",
      },
    };
  }
  const targetOrigin = await readSubmitTargetOrigin(
    page,
    alternateButton,
    alternateSelector,
    signal,
  );
  if (targetOrigin !== credentials.portalOrigin.value) {
    return {
      ok: false,
      refusal: {
        kind: "unexpected-origin",
        detail: `Alternate sign-in button targets unexpected origin ${targetOrigin ?? "unknown"}.`,
      },
    };
  }
  if (signal.aborted) {
    return {
      ok: false,
      refusal: {
        kind: "timeout",
        detail: "Login aborted before alternate sign-in.",
      },
    };
  }
  const remainingForClick = Math.min(
    timeoutMilliseconds,
    deadline - Date.now(),
  );
  if (remainingForClick <= 0) {
    return {
      ok: false,
      refusal: {
        kind: "timeout",
        detail: "Portal login timed out before alternate sign-in.",
      },
    };
  }
  await alternateButton.click({ timeout: remainingForClick });
  return await waitForAlternateSignInForm(
    page,
    credentials,
    guard,
    deadline,
    timeoutMilliseconds,
    signal,
  );
}

export async function readBrowserLoginLocators(
  page: BrowserSessionHost,
  credentials: LoginCredentials,
  guard: BrowserOriginGuard,
  deadline: number,
  timeoutMilliseconds: number,
  signal: AbortSignal,
): Promise<LoginLocatorLookup> {
  const preLoginWall = await checkPreLoginWalls(
    page,
    credentials,
    guard,
    signal,
    true,
  );
  if (preLoginWall !== null) return { ok: false, refusal: preLoginWall };

  let locators = await findLoginFormLocators(
    page,
    credentials.selectors,
    signal,
  );
  if (locators === null) {
    const alternate = await openAlternateSignInForm(
      page,
      credentials,
      guard,
      deadline,
      timeoutMilliseconds,
      signal,
    );
    if (!alternate.ok) return alternate;
    locators = alternate.locators;
  }

  const allowedOrigin = credentials.portalOrigin.value;
  const actionOrigin = await readFormActionOrigin(
    page,
    credentials.selectors.passwordInput,
    signal,
  );
  if (actionOrigin !== allowedOrigin) {
    return {
      ok: false,
      refusal: {
        kind: "unexpected-origin",
        detail: `Login form action targets unexpected origin ${actionOrigin ?? "unknown"}.`,
      },
    };
  }
  const submitOrigin = await readSubmitTargetOrigin(
    page,
    locators.submit,
    credentials.selectors.submitButton,
    signal,
  );
  if (submitOrigin !== allowedOrigin) {
    return {
      ok: false,
      refusal: {
        kind: "unexpected-origin",
        detail: `Login submit button targets unexpected origin ${submitOrigin ?? "unknown"}.`,
      },
    };
  }
  return { ok: true, locators };
}
