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

type VisibleLocatorLookup =
  | { readonly ok: true; readonly locator: BrowserSessionLocator | null }
  | { readonly ok: false; readonly refusal: PreSubmitRefusal };

type SelectorVisibilityLookup =
  | { readonly ok: true; readonly visible: boolean }
  | { readonly ok: false; readonly refusal: PreSubmitRefusal };

type FormLocatorLookup =
  | { readonly ok: true; readonly locators: BrowserLoginLocators | null }
  | { readonly ok: false; readonly refusal: PreSubmitRefusal };

type LocatorCountLookup =
  | {
      readonly ok: true;
      readonly matches: BrowserSessionLocator | null;
      readonly count: number;
    }
  | { readonly ok: false; readonly refusal: PreSubmitRefusal };

type EvaluatedTarget = {
  readonly formAction: string | null;
  readonly enclosingAction: string;
  readonly baseUri: string;
  readonly documentUri: string;
};

const transientLocatorErrorMarkers = [
  "Execution context was destroyed",
  "Cannot find context",
  "Most likely because of a navigation",
  "Frame was detached",
  "Target closed",
  "Element is not attached to the DOM",
];

function isTransientLocatorError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return transientLocatorErrorMarkers.some((marker) =>
    message.includes(marker),
  );
}

function lookupRefusal(
  kind: PreSubmitRefusal["kind"],
  detail: string,
): { readonly ok: false; readonly refusal: PreSubmitRefusal } {
  return { ok: false, refusal: { kind, detail } };
}

function selectorReadRefusal(selector: string): PreSubmitRefusal {
  return {
    kind: "selector-drift",
    detail: `Selector ${JSON.stringify(selector)} could not be evaluated. Repair: fix the CSS selector syntax in Root login config.`,
  };
}

function resolveTargetOrigin(
  rawTarget: string,
  baseUri: string,
  documentUri: string,
): string | null {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) {
    return readBrowserOrigin(documentUri.length > 0 ? documentUri : baseUri);
  }
  try {
    const resolved = new URL(trimmed, baseUri);
    return readBrowserOrigin(resolved.href);
  } catch {
    return null;
  }
}

async function readSelectorMatches(
  page: BrowserSessionHost,
  selector: string,
  signal: AbortSignal,
): Promise<LocatorCountLookup> {
  if (signal.aborted) {
    throw new Error("Login aborted while inspecting page selectors.");
  }
  try {
    const matches = page.locator(selector);
    return { ok: true, matches, count: await matches.count() };
  } catch (error) {
    if (signal.aborted) throw error;
    if (isTransientLocatorError(error)) {
      return { ok: true, matches: null, count: 0 };
    }
    return { ok: false, refusal: selectorReadRefusal(selector) };
  }
}

async function checkCandidateVisible(
  candidate: BrowserSessionLocator,
  selector: string,
  signal: AbortSignal,
): Promise<SelectorVisibilityLookup> {
  if (signal.aborted) {
    throw new Error("Login aborted while inspecting page selectors.");
  }
  try {
    return { ok: true, visible: await candidate.isVisible() };
  } catch (error) {
    if (signal.aborted) throw error;
    if (isTransientLocatorError(error)) return { ok: true, visible: false };
    return { ok: false, refusal: selectorReadRefusal(selector) };
  }
}

async function readVisibleBrowserLocator(
  page: BrowserSessionHost,
  selector: string,
  signal: AbortSignal,
): Promise<VisibleLocatorLookup> {
  const matched = await readSelectorMatches(page, selector, signal);
  if (!matched.ok) return matched;
  if (matched.matches === null) return { ok: true, locator: null };
  for (let index = 0; index < matched.count; index += 1) {
    const candidate = matched.matches.nth(index);
    const visibility = await checkCandidateVisible(candidate, selector, signal);
    if (!visibility.ok) return visibility;
    if (visibility.visible) return { ok: true, locator: candidate };
  }
  return { ok: true, locator: null };
}

export async function checkVisibleSelector(
  page: BrowserSessionHost,
  selector: string,
  signal: AbortSignal,
): Promise<SelectorVisibilityLookup> {
  const lookup = await readVisibleBrowserLocator(page, selector, signal);
  if (!lookup.ok) return lookup;
  return { ok: true, visible: lookup.locator !== null };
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
    const documentUri = element.ownerDocument?.URL ?? "";
    const formAction = element.hasAttribute("formaction")
      ? (element.getAttribute("formaction") ?? "")
      : null;
    const form =
      element.form !== undefined ? element.form : element.closest("form");
    const enclosingAction =
      form === null ? "" : (form.getAttribute("action") ?? "");
    return { formAction, enclosingAction, baseUri, documentUri };
  });
}

async function readTargetOrigin(
  locator: BrowserSessionLocator,
  signal: AbortSignal,
  mode: "form-action" | "submit-target",
): Promise<string | null> {
  const target = await readElementTarget(
    locator,
    signal,
    mode === "form-action"
      ? "Login aborted while inspecting form action."
      : "Login aborted while inspecting submit target.",
  );
  const rawTarget =
    mode === "form-action"
      ? target.enclosingAction
      : (target.formAction ?? target.enclosingAction);
  return resolveTargetOrigin(rawTarget, target.baseUri, target.documentUri);
}

type OriginCheckPhase = "initial" | "follow-up";

type BrowserOriginGuardCheck = {
  readonly page: BrowserSessionHost;
  readonly portalOrigin: PortalOrigin;
  readonly guard: BrowserOriginGuard;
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

type PreLoginWallCheck = Pick<
  BrowserLoginLocatorRequest,
  "page" | "credentials" | "guard" | "signal"
> & { readonly phase: OriginCheckPhase };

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
  const wallMarkers: readonly (readonly [string, PreSubmitRefusal])[] = [
    [
      check.credentials.selectors.mfaMarker,
      { kind: "mfa-wall", detail: "Portal displayed MFA before sign-in." },
    ],
    [
      check.credentials.selectors.captchaMarker,
      {
        kind: "captcha-wall",
        detail: "Portal displayed CAPTCHA before sign-in.",
      },
    ],
  ];
  for (const [selector, refusal] of wallMarkers) {
    const lookup = await checkVisibleSelector(
      check.page,
      selector,
      check.signal,
    );
    if (!lookup.ok) return lookup.refusal;
    if (lookup.visible) return refusal;
  }
  return null;
}

async function findLoginFormLocators(
  page: BrowserSessionHost,
  selectors: LoginCredentials["selectors"],
  signal: AbortSignal,
): Promise<FormLocatorLookup> {
  const username = await readVisibleBrowserLocator(
    page,
    selectors.usernameInput,
    signal,
  );
  if (!username.ok) return username;
  if (username.locator === null) return { ok: true, locators: null };
  const password = await readVisibleBrowserLocator(
    page,
    selectors.passwordInput,
    signal,
  );
  if (!password.ok) return password;
  if (password.locator === null) return { ok: true, locators: null };
  const submit = await readVisibleBrowserLocator(
    page,
    selectors.submitButton,
    signal,
  );
  if (!submit.ok) return submit;
  if (submit.locator === null) return { ok: true, locators: null };
  return {
    ok: true,
    locators: {
      username: username.locator,
      password: password.locator,
      submit: submit.locator,
    },
  };
}

const transitionAborted = lookupRefusal(
  "timeout",
  "Login aborted while waiting for alternate sign-in form.",
);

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
  const formLookup = await findLoginFormLocators(
    request.page,
    request.credentials.selectors,
    request.signal,
  );
  if (!formLookup.ok) return formLookup;
  return formLookup.locators === null
    ? null
    : { ok: true, locators: formLookup.locators };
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
  return lookupRefusal(
    "selector-drift",
    "Login form selectors were not found after clicking alternate sign-in.",
  );
}

async function openAlternateSignInForm(
  request: BrowserLoginLocatorRequest,
): Promise<LoginLocatorLookup> {
  const alternateSelector = request.credentials.selectors.alternateSignInButton;
  if (alternateSelector === undefined) {
    return lookupRefusal(
      "selector-drift",
      "Login form selectors were not found on the Portal login page.",
    );
  }
  const alternateLookup = await readVisibleBrowserLocator(
    request.page,
    alternateSelector,
    request.signal,
  );
  if (!alternateLookup.ok) return alternateLookup;
  const alternateButton = alternateLookup.locator;
  if (alternateButton === null) {
    return lookupRefusal(
      "selector-drift",
      "Login form selectors were not found on the Portal login page.",
    );
  }
  const targetOrigin = await readTargetOrigin(
    alternateButton,
    request.signal,
    "submit-target",
  );
  if (targetOrigin !== request.credentials.portalOrigin.value) {
    return lookupRefusal(
      "unexpected-origin",
      `Alternate sign-in button targets unexpected origin ${targetOrigin ?? "unknown"}.`,
    );
  }
  if (request.signal.aborted) {
    return lookupRefusal("timeout", "Login aborted before alternate sign-in.");
  }
  const remainingForClick = Math.min(
    request.timeout.value,
    request.deadline - request.now(),
  );
  if (remainingForClick <= 0) {
    return lookupRefusal(
      "timeout",
      "Portal login timed out before alternate sign-in.",
    );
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

  const initialForm = await findLoginFormLocators(
    request.page,
    request.credentials.selectors,
    request.signal,
  );
  if (!initialForm.ok) return initialForm;
  let locators = initialForm.locators;
  if (locators === null) {
    const alternate = await openAlternateSignInForm(request);
    if (!alternate.ok) return alternate;
    locators = alternate.locators;
  }

  const allowedOrigin = request.credentials.portalOrigin.value;
  const actionOrigin = await readTargetOrigin(
    locators.password,
    request.signal,
    "form-action",
  );
  if (actionOrigin !== allowedOrigin) {
    return lookupRefusal(
      "unexpected-origin",
      `Login form action targets unexpected origin ${actionOrigin ?? "unknown"}.`,
    );
  }
  const submitOrigin = await readTargetOrigin(
    locators.submit,
    request.signal,
    "submit-target",
  );
  if (submitOrigin !== allowedOrigin) {
    return lookupRefusal(
      "unexpected-origin",
      `Login submit button targets unexpected origin ${submitOrigin ?? "unknown"}.`,
    );
  }
  return { ok: true, locators };
}
