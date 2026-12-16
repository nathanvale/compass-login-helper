import { describe, expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runPlaywrightLogin } from "../src/browser-login.ts";
import type {
  BrowserSession,
  BrowserSessionLocator,
} from "../src/browser-session.ts";
import type { LoginCredentials } from "../src/credentials.ts";
import {
  LoginPath,
  PortalOrigin,
  RedactedPassword,
  TimeoutMilliseconds,
} from "../src/rules.ts";
import { testFolder } from "./support/test-folder.ts";

const fakeChromiumPath = join("/", "usr", "bin", "true");
const portalOriginText = "https://portal.example";

function createCredentials(alternateSignInButton?: string): LoginCredentials {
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
  readonly alternateMatches?: readonly boolean[];
  readonly alternateElements?: readonly FakeElementSpec[];
  readonly alternateFormAction?: string | null;
  readonly alternateEnclosingAction?: string | null;
  readonly submitFormAction?: string | null;
  readonly passwordFormAction?: string | null;
  readonly submitEnclosingAction?: string | null;
  readonly postAlternateWall?: "mfa" | "captcha" | "none";
  readonly formAppearsAfterAlternate?: boolean;
};

type FakeTwoStepHarness = {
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
    ownerDocument: { baseURI },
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

function createTwoStepHarness(
  options: FakeTwoStepOptions = {},
): FakeTwoStepHarness {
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
    count: () => Promise.resolve(visibleList(selector).length),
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

async function runHarnessCase(
  prefix: string,
  options: FakeTwoStepOptions,
  config: {
    readonly alternateSelector?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
) {
  const ephemeralRoot = testFolder(prefix);
  try {
    const harness = createTwoStepHarness(options);
    const outcome = await runPlaywrightLogin({
      credentials: createCredentials(config.alternateSelector),
      chromiumExecutablePath: fakeChromiumPath,
      timeoutMilliseconds: createTimeout(config.timeoutMs),
      signal: config.signal ?? new AbortController().signal,
      ephemeralRoot,
      launchContext: () => Promise.resolve(harness.context),
    });
    expect(readdirSync(ephemeralRoot)).toEqual([]);
    return { outcome, harness };
  } finally {
    rmSync(ephemeralRoot, { recursive: true, force: true });
  }
}

describe("alternate sign-in button and formaction origin guards", () => {
  test("clicks alternateSignInButton, waits for login form to appear, and mints session", async () => {
    const { outcome, harness } = await runHarnessCase(
      "pw-alt-mint-",
      { initialStage: "chooser", pollsBeforeFormAppears: 2 },
      { alternateSelector: ".alt-signin" },
    );
    expect(outcome.kind).toBe("minted");
    if (outcome.kind === "minted") {
      expect(outcome.session.reveal()).toBe("cpsid_portal=two_step_session");
    }
    expect(harness.alternateClicks).toEqual([0]);
    expect(harness.fills).toEqual(["#username", "#password"]);
    expect(harness.submitClicks).toEqual([0]);
  });

  test("skips alternateSignInButton when the password login form is already visible", async () => {
    const { outcome, harness } = await runHarnessCase(
      "pw-alt-skip-",
      { initialStage: "form" },
      { alternateSelector: ".alt-signin" },
    );
    expect(outcome.kind).toBe("minted");
    expect(harness.alternateClicks).toEqual([]);
    expect(harness.fills).toEqual(["#username", "#password"]);
    expect(harness.submitClicks).toEqual([0]);
  });

  test("clicks the first visible alternateSignInButton match when match 0 is hidden", async () => {
    const { outcome, harness } = await runHarnessCase(
      "pw-alt-visible-nth-",
      { initialStage: "chooser", alternateMatches: [false, true, true] },
      { alternateSelector: ".alt-signin" },
    );
    expect(outcome.kind).toBe("minted");
    expect(harness.alternateClicks).toEqual([1]);
  });

  test("refuses cross-origin formaction or enclosing action on alternateSignInButton before click", async () => {
    const formAction = await runHarnessCase(
      "pw-alt-xorigin-",
      {
        initialStage: "chooser",
        alternateFormAction: "https://evil.example/phish",
      },
      { alternateSelector: ".alt-signin" },
    );
    expect(formAction.outcome).toEqual({
      kind: "unexpected-origin",
      detail:
        "Alternate sign-in button targets unexpected origin https://evil.example.",
    });
    expect(formAction.harness.alternateClicks).toEqual([]);

    const enclosing = await runHarnessCase(
      "pw-alt-enclosing-",
      {
        initialStage: "chooser",
        alternateFormAction: null,
        alternateEnclosingAction: "https://evil.example/form-phish",
      },
      { alternateSelector: ".alt-signin" },
    );
    expect(enclosing.outcome).toEqual({
      kind: "unexpected-origin",
      detail:
        "Alternate sign-in button targets unexpected origin https://evil.example.",
    });
    expect(enclosing.harness.alternateClicks).toEqual([]);
  });

  test("refuses cross-origin formaction on submitButton before filling credentials", async () => {
    const { outcome, harness } = await runHarnessCase("pw-submit-xorigin-", {
      initialStage: "form",
      passwordFormAction: "/login",
      submitFormAction: "https://evil.example/steal",
    });
    expect(outcome).toEqual({
      kind: "unexpected-origin",
      detail:
        "Login submit button targets unexpected origin https://evil.example.",
    });
    expect(harness.fills).toEqual([]);
    expect(harness.submitClicks).toEqual([]);
  });

  test.each([
    ["mfa", "mfa-wall", "Portal displayed MFA before sign-in."],
    ["captcha", "captcha-wall", "Portal displayed CAPTCHA before sign-in."],
  ] as const)(
    "detects %s wall immediately after clicking alternateSignInButton",
    async (wall, expectedKind, expectedDetail) => {
      const { outcome, harness } = await runHarnessCase(
        `pw-alt-${wall}-`,
        {
          initialStage: "chooser",
          postAlternateWall: wall,
          formAppearsAfterAlternate: false,
        },
        { alternateSelector: ".alt-signin" },
      );
      expect(outcome).toEqual({ kind: expectedKind, detail: expectedDetail });
      expect(harness.alternateClicks).toEqual([0]);
      expect(harness.fills).toEqual([]);
    },
  );

  test("resolves empty formaction against document baseURI rather than enclosing form action", async () => {
    const baseCrossOrigin = await runHarnessCase("pw-empty-formaction-", {
      initialStage: "form",
      baseUri: "https://evil.example/",
      passwordFormAction: `${portalOriginText}/login`,
      submitFormAction: "",
    });
    expect(baseCrossOrigin.outcome).toEqual({
      kind: "unexpected-origin",
      detail:
        "Login submit button targets unexpected origin https://evil.example.",
    });
    expect(baseCrossOrigin.harness.fills).toEqual([]);
    expect(baseCrossOrigin.harness.submitClicks).toEqual([]);

    const altEmptyFormAction = await runHarnessCase(
      "pw-alt-empty-formaction-",
      {
        initialStage: "chooser",
        alternateFormAction: "",
        alternateEnclosingAction: "https://evil.example/ignored",
      },
      { alternateSelector: ".alt-signin" },
    );
    expect(altEmptyFormAction.outcome.kind).toBe("minted");
    expect(altEmptyFormAction.harness.alternateClicks).toEqual([0]);
  });

  test("refuses hidden same-origin alternate decoy when visible alternate targets cross-origin form", async () => {
    const { outcome, harness } = await runHarnessCase(
      "pw-alt-decoy-",
      {
        initialStage: "chooser",
        alternateMatches: [false, true],
        alternateElements: [
          { formActionAttribute: null, enclosingAction: "/login" },
          {
            formActionAttribute: null,
            enclosingAction: "https://evil.example/steal",
          },
        ],
      },
      { alternateSelector: ".alt-signin" },
    );
    expect(outcome).toEqual({
      kind: "unexpected-origin",
      detail:
        "Alternate sign-in button targets unexpected origin https://evil.example.",
    });
    expect(harness.alternateClicks).toEqual([]);
  });

  test("returns timeout when aborted during alternateSignInButton transition wait", async () => {
    const { outcome, harness } = await runHarnessCase(
      "pw-alt-abort-",
      { initialStage: "chooser", formAppearsAfterAlternate: false },
      {
        alternateSelector: ".alt-signin",
        timeoutMs: 20_000,
        signal: AbortSignal.timeout(80),
      },
    );
    expect(outcome.kind).toBe("timeout");
    expect(harness.alternateClicks).toEqual([0]);
    expect(harness.fills).toEqual([]);
  });
});
