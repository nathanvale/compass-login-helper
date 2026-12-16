import { setTimeout as waitMilliseconds } from "node:timers/promises";
import type {
  BrowserOriginGuard,
  BrowserSessionHost,
  BrowserSessionLocator,
} from "./browser-session.ts";
import { readBrowserOrigin } from "./browser-session.ts";
import type { LoginCredentials } from "./credentials.ts";
import type { PortalOrigin, TimeoutMilliseconds } from "./rules.ts";

export type PreSubmitRefusal =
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

type EvaluatedTarget = {
  readonly formAction: string | null;
  readonly enclosingAction: string;
  readonly baseUri: string;
};

function resolveTargetOrigin(
  rawTarget: string,
  baseUri: string,
): string | null {
  const trimmed = rawTarget.trim();
  try {
    const resolved = new URL(trimmed.length === 0 ? baseUri : trimmed, baseUri);
    return readBrowserOrigin(resolved.href);
  } catch {
    return null;
  }
}

async function readVisibleBrowserLocator(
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

export async function checkVisibleSelector(
  page: BrowserSessionHost,
  selector: string,
  signal: AbortSignal,
): Promise<boolean> {
  return (await readVisibleBrowserLocator(page, selector, signal)) !== null;
}

async function readElementTarget(
  locator: BrowserSessionLocator,
  signal: AbortSignal,
  abortMessage: string,
): Promise<EvaluatedTarget> {
  if (signal.aborted) {
    throw new Error(abortMessage);
  }
  return await locator.evaluate((element): EvaluatedTarget => {
    const baseUri = element.ownerDocument?.baseURI ?? "";
    const formAction = element.hasAttribute("formaction")
      ? (element.getAttribute("formaction") ?? "")
      : null;
    const form =
      element.form !== undefined ? element.form : element.closest("form");
    const enclosingAction =
      form === null ? "" : (form.getAttribute("action") ?? "");
    return { formAction, enclosingAction, baseUri };
  });
}

async function readFormActionOrigin(
  locator: BrowserSessionLocator,
  signal: AbortSignal,
): Promise<string | null> {
  const target = await readElementTarget(
    locator,
    signal,
    "Login aborted while inspecting form action.",
  );
  return resolveTargetOrigin(target.enclosingAction, target.baseUri);
}

async function readSubmitTargetOrigin(
  locator: BrowserSessionLocator,
  signal: AbortSignal,
): Promise<string | null> {
  const target = await readElementTarget(
    locator,
    signal,
    "Login aborted while inspecting submit target.",
  );
  return resolveTargetOrigin(
    target.formAction ?? target.enclosingAction,
    target.baseUri,
  );
}

type OriginCheckPhase = "initial" | "follow-up";

type BrowserOriginGuardCheck = {
  readonly page: BrowserSessionHost;
  readonly portalOrigin: PortalOrigin;
  readonly guard: BrowserOriginGuard;
  readonly phase: OriginCheckPhase;
};

type PreLoginWallCheck = {
  readonly page: BrowserSessionHost;
  readonly credentials: LoginCredentials;
  readonly guard: BrowserOriginGuard;
  readonly signal: AbortSignal;
  readonly phase: OriginCheckPhase;
};

type BrowserLoginLocatorRequest = {
  readonly page: BrowserSessionHost;
  readonly credentials: LoginCredentials;
  readonly guard: BrowserOriginGuard;
  readonly deadline: number;
  readonly timeout: TimeoutMilliseconds;
  readonly now: () => number;
  readonly signal: AbortSignal;
};

export function checkBrowserOriginGuard(
  check: BrowserOriginGuardCheck,
): PreSubmitRefusal | null {
  if (check.guard.blockedCrossOriginPost !== null) {
    return {
      kind: "unexpected-origin",
      detail: `Blocked cross-origin POST to ${check.guard.blockedCrossOriginPost}.`,
    };
  }
  if (check.guard.blockedCrossOrigin !== null) {
    return {
      kind: "unexpected-origin",
      detail: `Blocked cross-origin navigation to ${check.guard.blockedCrossOrigin}.`,
    };
  }
  const currentOrigin = readBrowserOrigin(check.page.url());
  if (currentOrigin !== check.portalOrigin.value) {
    return {
      kind: "unexpected-origin",
      detail:
        check.phase === "initial"
          ? "Initial login page redirected outside the Portal origin."
          : `Top-frame navigated to unexpected origin ${currentOrigin ?? "unknown"}.`,
    };
  }
  return null;
}

async function checkPreLoginWalls(
  check: PreLoginWallCheck,
): Promise<PreSubmitRefusal | null> {
  const originFailure = checkBrowserOriginGuard({
    page: check.page,
    portalOrigin: check.credentials.portalOrigin,
    guard: check.guard,
    phase: check.phase,
  });
  if (originFailure !== null) return originFailure;
  if (
    await checkVisibleSelector(
      check.page,
      check.credentials.selectors.mfaMarker,
      check.signal,
    )
  )
    return { kind: "mfa-wall", detail: "Portal displayed MFA before sign-in." };
  if (
    await checkVisibleSelector(
      check.page,
      check.credentials.selectors.captchaMarker,
      check.signal,
    )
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
  request: BrowserLoginLocatorRequest,
): Promise<LoginLocatorLookup | null> {
  if (request.signal.aborted) return transitionAborted;
  const wall = await checkPreLoginWalls({
    page: request.page,
    credentials: request.credentials,
    guard: request.guard,
    signal: request.signal,
    phase: "follow-up",
  });
  if (wall !== null) return { ok: false, refusal: wall };
  const locators = await findLoginFormLocators(
    request.page,
    request.credentials.selectors,
    request.signal,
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
  request: BrowserLoginLocatorRequest,
): Promise<LoginLocatorLookup> {
  const startedAt = request.now();
  const remainingBudget = Math.max(0, request.deadline - startedAt);
  const waitDeadline =
    startedAt + Math.min(request.timeout.value, remainingBudget);
  for (;;) {
    const step = await pollAlternateSignInStep(request);
    if (step !== null) return step;
    const remaining = waitDeadline - request.now();
    if (remaining <= 0) break;
    if (!(await pauseTransitionStep(remaining, request.signal))) {
      return transitionAborted;
    }
  }
  const finalStep = await pollAlternateSignInStep(request);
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
  request: BrowserLoginLocatorRequest,
): Promise<LoginLocatorLookup> {
  const alternateSelector = request.credentials.selectors.alternateSignInButton;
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
    request.page,
    alternateSelector,
    request.signal,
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
    alternateButton,
    request.signal,
  );
  if (targetOrigin !== request.credentials.portalOrigin.value) {
    return {
      ok: false,
      refusal: {
        kind: "unexpected-origin",
        detail: `Alternate sign-in button targets unexpected origin ${targetOrigin ?? "unknown"}.`,
      },
    };
  }
  if (request.signal.aborted) {
    return {
      ok: false,
      refusal: {
        kind: "timeout",
        detail: "Login aborted before alternate sign-in.",
      },
    };
  }
  const remainingForClick = Math.min(
    request.timeout.value,
    request.deadline - request.now(),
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
  return await waitForAlternateSignInForm(request);
}

export async function readBrowserLoginLocators(
  request: BrowserLoginLocatorRequest,
): Promise<LoginLocatorLookup> {
  const preLoginWall = await checkPreLoginWalls({
    page: request.page,
    credentials: request.credentials,
    guard: request.guard,
    signal: request.signal,
    phase: "initial",
  });
  if (preLoginWall !== null) return { ok: false, refusal: preLoginWall };

  let locators = await findLoginFormLocators(
    request.page,
    request.credentials.selectors,
    request.signal,
  );
  if (locators === null) {
    const alternate = await openAlternateSignInForm(request);
    if (!alternate.ok) return alternate;
    locators = alternate.locators;
  }

  const allowedOrigin = request.credentials.portalOrigin.value;
  const actionOrigin = await readFormActionOrigin(
    locators.password,
    request.signal,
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
    locators.submit,
    request.signal,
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
