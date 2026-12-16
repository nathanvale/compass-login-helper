import { describe, expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runPlaywrightLogin } from "../src/browser-login.ts";
import type { BrowserSession } from "../src/browser-session.ts";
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

type FakeLocator = {
  first(): FakeLocator;
  nth(index: number): FakeLocator;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  getAttribute(name: string): Promise<string | null>;
  fill(value: string, options?: { readonly timeout?: number }): Promise<void>;
  click(options?: { readonly timeout?: number }): Promise<void>;
};

type FakeTwoStepOptions = {
  readonly initialStage?: FakeStage;
  readonly pollsBeforeFormAppears?: number;
  readonly alternateMatches?: readonly boolean[];
  readonly alternateFormAction?: string | null;
  readonly alternateEnclosingAction?: string | null;
  readonly submitFormAction?: string | null;
  readonly passwordFormAction?: string | null;
  readonly postAlternateWall?: "mfa" | "captcha" | "none";
  readonly formAppearsAfterAlternate?: boolean;
};

type FakeTwoStepHarness = {
  readonly context: BrowserSession;
  readonly alternateClicks: number[];
  readonly fills: string[];
  readonly submitClicks: number[];
};

function buildAttributeMap(
  options: FakeTwoStepOptions,
): ReadonlyMap<string, string | null> {
  const altFormAction =
    options.alternateFormAction === undefined
      ? "/login?handler=SamlSignInAnotherWay"
      : options.alternateFormAction;
  const altAction =
    options.alternateEnclosingAction === undefined
      ? "/login"
      : options.alternateEnclosingAction;
  const submitFormAction =
    options.submitFormAction === undefined ? null : options.submitFormAction;
  const passwordAction =
    options.passwordFormAction === undefined
      ? "/login"
      : options.passwordFormAction;
  return new Map<string, string | null>([
    [".alt-signin:formaction", altFormAction],
    ["form:has(.alt-signin):action", altAction],
    ["#submit:formaction", submitFormAction],
    ["form:has(#password):action", passwordAction],
    ["form:has(#submit):action", passwordAction],
  ]);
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
  const attributes = buildAttributeMap(options);

  const visibleList = (selector: string): readonly boolean[] => {
    if (stage === "transitioning" && selector === "#username") {
      transitionPolls += 1;
      if (formAppears && transitionPolls > pollsNeeded) {
        stage = "form";
      }
    }
    return selectorMatchesForStage(selector, stage, options);
  };

  const makeLocator = (selector: string, index = 0): FakeLocator => ({
    first: () => makeLocator(selector, 0),
    nth: (nthIndex: number) => makeLocator(selector, nthIndex),
    count: () => {
      if (selector.startsWith("form:has(")) return Promise.resolve(1);
      return Promise.resolve(visibleList(selector).length);
    },
    isVisible: () => Promise.resolve(visibleList(selector)[index] ?? false),
    getAttribute: (name: string) =>
      Promise.resolve(attributes.get(`${selector}:${name}`) ?? null),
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

describe("alternate sign-in button and formaction origin guards", () => {
  test("clicks alternateSignInButton, waits for login form to appear, and mints session", async () => {
    const ephemeralRoot = testFolder("pw-alt-mint-");
    try {
      const harness = createTwoStepHarness({
        initialStage: "chooser",
        pollsBeforeFormAppears: 2,
      });
      const outcome = await runPlaywrightLogin({
        credentials: createCredentials(".alt-signin"),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: () => Promise.resolve(harness.context),
      });
      expect(outcome.kind).toBe("minted");
      if (outcome.kind === "minted") {
        expect(outcome.session.reveal()).toBe("cpsid_portal=two_step_session");
      }
      expect(harness.alternateClicks).toEqual([0]);
      expect(harness.fills).toEqual(["#username", "#password"]);
      expect(harness.submitClicks).toEqual([0]);
      expect(readdirSync(ephemeralRoot)).toEqual([]);
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });

  test("skips alternateSignInButton when the password login form is already visible", async () => {
    const ephemeralRoot = testFolder("pw-alt-skip-");
    try {
      const harness = createTwoStepHarness({ initialStage: "form" });
      const outcome = await runPlaywrightLogin({
        credentials: createCredentials(".alt-signin"),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: () => Promise.resolve(harness.context),
      });
      expect(outcome.kind).toBe("minted");
      expect(harness.alternateClicks).toEqual([]);
      expect(harness.fills).toEqual(["#username", "#password"]);
      expect(harness.submitClicks).toEqual([0]);
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });

  test("clicks the first visible alternateSignInButton match when match 0 is hidden", async () => {
    const ephemeralRoot = testFolder("pw-alt-visible-nth-");
    try {
      const harness = createTwoStepHarness({
        initialStage: "chooser",
        alternateMatches: [false, true, true],
      });
      const outcome = await runPlaywrightLogin({
        credentials: createCredentials(".alt-signin"),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: () => Promise.resolve(harness.context),
      });
      expect(outcome.kind).toBe("minted");
      expect(harness.alternateClicks).toEqual([1]);
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });

  test("refuses cross-origin formaction or enclosing action on alternateSignInButton before click", async () => {
    const ephemeralRoot = testFolder("pw-alt-xorigin-");
    try {
      const formActionHarness = createTwoStepHarness({
        initialStage: "chooser",
        alternateFormAction: "https://evil.example/phish",
      });
      const formActionOutcome = await runPlaywrightLogin({
        credentials: createCredentials(".alt-signin"),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: () => Promise.resolve(formActionHarness.context),
      });
      expect(formActionOutcome).toEqual({
        kind: "unexpected-origin",
        detail:
          "Alternate sign-in button targets unexpected origin https://evil.example.",
      });
      expect(formActionHarness.alternateClicks).toEqual([]);

      const enclosingHarness = createTwoStepHarness({
        initialStage: "chooser",
        alternateFormAction: null,
        alternateEnclosingAction: "https://evil.example/form-phish",
      });
      const enclosingOutcome = await runPlaywrightLogin({
        credentials: createCredentials(".alt-signin"),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: () => Promise.resolve(enclosingHarness.context),
      });
      expect(enclosingOutcome).toEqual({
        kind: "unexpected-origin",
        detail:
          "Alternate sign-in button targets unexpected origin https://evil.example.",
      });
      expect(enclosingHarness.alternateClicks).toEqual([]);
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });

  test("refuses cross-origin formaction on submitButton before filling credentials", async () => {
    const ephemeralRoot = testFolder("pw-submit-xorigin-");
    try {
      const harness = createTwoStepHarness({
        initialStage: "form",
        passwordFormAction: "/login",
        submitFormAction: "https://evil.example/steal",
      });
      const outcome = await runPlaywrightLogin({
        credentials: createCredentials(),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTimeout(),
        signal: new AbortController().signal,
        ephemeralRoot,
        launchContext: () => Promise.resolve(harness.context),
      });
      expect(outcome).toEqual({
        kind: "unexpected-origin",
        detail:
          "Login submit button targets unexpected origin https://evil.example.",
      });
      expect(harness.fills).toEqual([]);
      expect(harness.submitClicks).toEqual([]);
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });

  test.each([
    ["mfa", "mfa-wall", "Portal displayed MFA before sign-in."],
    ["captcha", "captcha-wall", "Portal displayed CAPTCHA before sign-in."],
  ] as const)(
    "detects %s wall immediately after clicking alternateSignInButton",
    async (wall, expectedKind, expectedDetail) => {
      const ephemeralRoot = testFolder(`pw-alt-${wall}-`);
      try {
        const harness = createTwoStepHarness({
          initialStage: "chooser",
          postAlternateWall: wall,
          formAppearsAfterAlternate: false,
        });
        const outcome = await runPlaywrightLogin({
          credentials: createCredentials(".alt-signin"),
          chromiumExecutablePath: fakeChromiumPath,
          timeoutMilliseconds: createTimeout(),
          signal: new AbortController().signal,
          ephemeralRoot,
          launchContext: () => Promise.resolve(harness.context),
        });
        expect(outcome).toEqual({ kind: expectedKind, detail: expectedDetail });
        expect(harness.alternateClicks).toEqual([0]);
        expect(harness.fills).toEqual([]);
      } finally {
        rmSync(ephemeralRoot, { recursive: true, force: true });
      }
    },
  );

  test("returns timeout promptly when aborted during alternateSignInButton transition wait", async () => {
    const ephemeralRoot = testFolder("pw-alt-abort-");
    try {
      const harness = createTwoStepHarness({
        initialStage: "chooser",
        formAppearsAfterAlternate: false,
      });
      const startedAt = Date.now();
      const outcome = await runPlaywrightLogin({
        credentials: createCredentials(".alt-signin"),
        chromiumExecutablePath: fakeChromiumPath,
        timeoutMilliseconds: createTimeout(20_000),
        signal: AbortSignal.timeout(80),
        ephemeralRoot,
        launchContext: () => Promise.resolve(harness.context),
      });
      expect(outcome.kind).toBe("timeout");
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(harness.alternateClicks).toEqual([0]);
      expect(harness.fills).toEqual([]);
    } finally {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  });
});
