import { expect } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runPlaywrightLogin } from "../../src/browser-login.ts";
import type {
  BrowserSession,
  BrowserSessionLocator,
} from "../../src/browser-session.ts";
import type { LoginCredentials } from "../../src/credentials.ts";
import {
  LoginPath,
  PortalOrigin,
  RedactedPassword,
  TimeoutMilliseconds,
} from "../../src/rules.ts";
import { testFolder } from "./test-folder.ts";

const fakeChromiumPath = join("/", "usr", "bin", "true");
export const portalOriginText = "https://portal.example";

function createCredentials(
  alternateSignInButton?: string,
  selectorOverrides: Readonly<Partial<LoginCredentials["selectors"]>> = {},
): LoginCredentials {
  const origin = PortalOrigin.parse(portalOriginText);
  const loginPath = LoginPath.parse("/login");
  const password = RedactedPassword.parse("test-only-password");
  if (!origin.ok || !loginPath.ok || !password.ok) {
    throw new Error("Failed to construct test credentials.");
  }
  return {
    portalOrigin: origin.value,
    loginPath: loginPath.value,
    username: "user@portal.example",
    password: password.value,
    selectors: {
      usernameInput: "#username",
      passwordInput: "#password",
      submitButton: "#submit",
      ...(alternateSignInButton === undefined ? {} : { alternateSignInButton }),
      postLoginMarker: "#portal-home",
      mfaMarker: "#mfa-challenge",
      captchaMarker: "#captcha-challenge",
      errorMarker: "#login-error",
      ...selectorOverrides,
    },
  };
}

function createTimeout(ms = 10_000): TimeoutMilliseconds {
  const parsed = TimeoutMilliseconds.parse(ms);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

type FakeStage = "chooser" | "transitioning" | "form" | "submitted";

type FakeElementSpec = {
  readonly formActionAttribute?: string | null;
  readonly enclosingAction?: string | null;
};

type FakeTwoStepOptions = {
  readonly initialStage?: FakeStage;
  readonly pollsBeforeFormAppears?: number;
  readonly baseUri?: string;
  readonly documentUrl?: string;
  readonly alternateMatches?: readonly boolean[];
  readonly alternateElements?: readonly FakeElementSpec[];
  readonly alternateFormAction?: string | null;
  readonly alternateEnclosingAction?: string | null;
  readonly submitFormAction?: string | null;
  readonly passwordFormAction?: string | null;
  readonly submitEnclosingAction?: string | null;
  readonly postAlternateWall?: "mfa" | "captcha" | "none";
  readonly formAppearsAfterAlternate?: boolean;
  readonly countError?: (selector: string, stage: FakeStage) => Error | null;
};

type FakeTwoStepFixture = {
  readonly context: BrowserSession;
  readonly alternateClicks: number[];
  readonly fills: string[];
  readonly submitClicks: number[];
};

function resolveAlternateElementSpec(
  index: number,
  options: FakeTwoStepOptions,
): {
  readonly formActionAttr: string | null;
  readonly enclosingAction: string | null;
} {
  const perMatch = options.alternateElements?.[index];
  if (perMatch !== undefined) {
    return {
      formActionAttr: perMatch.formActionAttribute ?? null,
      enclosingAction:
        perMatch.enclosingAction === undefined
          ? "/login"
          : perMatch.enclosingAction,
    };
  }
  return {
    formActionAttr:
      options.alternateFormAction === undefined
        ? "/login?handler=SamlSignInAnotherWay"
        : options.alternateFormAction,
    enclosingAction:
      options.alternateEnclosingAction === undefined
        ? "/login"
        : options.alternateEnclosingAction,
  };
}

function resolveElementSpec(
  selector: string,
  index: number,
  options: FakeTwoStepOptions,
): {
  readonly formActionAttr: string | null;
  readonly enclosingAction: string | null;
} {
  const defaultPasswordAction =
    options.passwordFormAction === undefined
      ? "/login"
      : options.passwordFormAction;
  if (selector === ".alt-signin") {
    return resolveAlternateElementSpec(index, options);
  }
  if (selector === "#submit") {
    return {
      formActionAttr:
        options.submitFormAction === undefined
          ? null
          : options.submitFormAction,
      enclosingAction:
        options.submitEnclosingAction === undefined
          ? defaultPasswordAction
          : options.submitEnclosingAction,
    };
  }
  return {
    formActionAttr: null,
    enclosingAction:
      selector === "#password" ? defaultPasswordAction : "/login",
  };
}

type FakeEvaluatedElement = Parameters<
  Parameters<BrowserSessionLocator["evaluate"]>[0]
>[0];

function buildFakeElement(
  selector: string,
  index: number,
  options: FakeTwoStepOptions,
): FakeEvaluatedElement {
  const baseURI = options.baseUri ?? `${portalOriginText}/login`;
  const URL = options.documentUrl ?? `${portalOriginText}/login`;
  const { formActionAttr, enclosingAction } = resolveElementSpec(
    selector,
    index,
    options,
  );
  const form =
    enclosingAction === null
      ? null
      : {
          getAttribute: (name: string) =>
            name === "action" ? enclosingAction : null,
        };
  return {
    ownerDocument: { baseURI, URL },
    form,
    hasAttribute: (name: string) =>
      name === "formaction" && formActionAttr !== null,
    getAttribute: (name: string) =>
      name === "formaction" ? formActionAttr : null,
    closest: (query: string) => (query === "form" ? form : null),
  };
}

function selectorMatchesForStage(
  selector: string,
  stage: FakeStage,
  options: FakeTwoStepOptions,
): readonly boolean[] {
  const bySelector: Readonly<Record<string, () => readonly boolean[]>> = {
    ".alt-signin": () =>
      stage === "chooser" ? (options.alternateMatches ?? [true]) : [],
    "#mfa-challenge": () =>
      stage === "transitioning" && options.postAlternateWall === "mfa"
        ? [true]
        : [],
    "#captcha-challenge": () =>
      stage === "transitioning" && options.postAlternateWall === "captcha"
        ? [true]
        : [],
    "#username": () => (stage === "form" ? [true] : []),
    "#password": () => (stage === "form" ? [true] : []),
    "#submit": () => (stage === "form" ? [true] : []),
    "#portal-home": () => (stage === "submitted" ? [true] : []),
  };
  return bySelector[selector]?.() ?? [];
}

function createTwoStepFixture(
  options: FakeTwoStepOptions = {},
): FakeTwoStepFixture {
  let stage: FakeStage = options.initialStage ?? "chooser";
  let transitionPolls = 0;
  const pollsNeeded = options.pollsBeforeFormAppears ?? 0;
  const formAppears = options.formAppearsAfterAlternate ?? true;
  const alternateClicks: number[] = [];
  const fills: string[] = [];
  const submitClicks: number[] = [];

  const visibleList = (selector: string): readonly boolean[] => {
    if (stage === "transitioning" && selector === "#username") {
      transitionPolls += 1;
      if (formAppears && transitionPolls > pollsNeeded) {
        stage = "form";
      }
    }
    return selectorMatchesForStage(selector, stage, options);
  };

  const makeLocator = (selector: string, index = 0): BrowserSessionLocator => ({
    nth: (nthIndex: number) => makeLocator(selector, nthIndex),
    count: () => {
      const error = options.countError?.(selector, stage) ?? null;
      if (error !== null) return Promise.reject(error);
      return Promise.resolve(visibleList(selector).length);
    },
    isVisible: () => Promise.resolve(visibleList(selector)[index] ?? false),
    evaluate: <Result>(
      pageFunction: (element: FakeEvaluatedElement) => Result,
    ): Promise<Result> =>
      Promise.resolve(pageFunction(buildFakeElement(selector, index, options))),
    fill: () => {
      fills.push(selector);
      return Promise.resolve();
    },
    click: () => {
      if (selector === ".alt-signin") {
        alternateClicks.push(index);
        stage = "transitioning";
      } else if (selector === "#submit") {
        submitClicks.push(index);
        stage = "submitted";
      }
      return Promise.resolve();
    },
  });

  const page = {
    url: () => `${portalOriginText}/login`,
    goto: () => Promise.resolve(null),
    locator: (selector: string) => makeLocator(selector),
    waitForLoadState: () => Promise.resolve(),
    mainFrame: () => ({}),
  };

  const context = {
    pages: () => [page],
    newPage: () => Promise.resolve(page),
    route: () => Promise.resolve(),
    cookies: () =>
      Promise.resolve([
        {
          name: "cpsid_portal",
          value: "two_step_session",
          domain: "portal.example",
        },
      ]),
    close: () => Promise.resolve(),
    browser: () => null,
  };

  return { context, alternateClicks, fills, submitClicks };
}

export async function runSelectorFixtureCase(
  prefix: string,
  options: FakeTwoStepOptions,
  config: {
    readonly alternateSelector?: string;
    readonly selectorOverrides?: Readonly<
      Partial<LoginCredentials["selectors"]>
    >;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
) {
  const ephemeralRoot = testFolder(prefix);
  try {
    const fixture = createTwoStepFixture(options);
    const outcome = await runPlaywrightLogin({
      credentials: createCredentials(
        config.alternateSelector,
        config.selectorOverrides,
      ),
      chromiumExecutablePath: fakeChromiumPath,
      timeoutMilliseconds: createTimeout(config.timeoutMs),
      signal: config.signal ?? new AbortController().signal,
      ephemeralRoot,
      launchContext: () => Promise.resolve(fixture.context),
    });
    expect(readdirSync(ephemeralRoot)).toEqual([]);
    return { outcome, fixture };
  } finally {
    rmSync(ephemeralRoot, { recursive: true, force: true });
  }
}
