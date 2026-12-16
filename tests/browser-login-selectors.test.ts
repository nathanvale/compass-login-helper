import { describe, expect, test } from "bun:test";
import {
  portalOriginText,
  runSelectorFixtureCase,
} from "./support/browser-login-selector-fixture.ts";

describe("alternate sign-in button and formaction origin guards", () => {
  test("clicks alternateSignInButton, waits for login form to appear, and mints session", async () => {
    const { outcome, fixture } = await runSelectorFixtureCase(
      "pw-alt-mint-",
      { initialStage: "chooser", pollsBeforeFormAppears: 2 },
      { alternateSelector: ".alt-signin" },
    );
    expect(outcome.kind).toBe("minted");
    if (outcome.kind === "minted") {
      expect(outcome.session.reveal()).toBe("cpsid_portal=two_step_session");
    }
    expect(fixture.alternateClicks).toEqual([0]);
    expect(fixture.fills).toEqual(["#username", "#password"]);
    expect(fixture.submitClicks).toEqual([0]);
  });

  test("skips alternateSignInButton when the password login form is already visible", async () => {
    const { outcome, fixture } = await runSelectorFixtureCase(
      "pw-alt-skip-",
      { initialStage: "form" },
      { alternateSelector: ".alt-signin" },
    );
    expect(outcome.kind).toBe("minted");
    expect(fixture.alternateClicks).toEqual([]);
    expect(fixture.fills).toEqual(["#username", "#password"]);
    expect(fixture.submitClicks).toEqual([0]);
  });

  test("clicks the first visible alternateSignInButton match when match 0 is hidden", async () => {
    const { outcome, fixture } = await runSelectorFixtureCase(
      "pw-alt-visible-nth-",
      { initialStage: "chooser", alternateMatches: [false, true, true] },
      { alternateSelector: ".alt-signin" },
    );
    expect(outcome.kind).toBe("minted");
    expect(fixture.alternateClicks).toEqual([1]);
  });

  test("refuses cross-origin formaction or enclosing action on alternateSignInButton before click", async () => {
    const formAction = await runSelectorFixtureCase(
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
    expect(formAction.fixture.alternateClicks).toEqual([]);

    const enclosing = await runSelectorFixtureCase(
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
    expect(enclosing.fixture.alternateClicks).toEqual([]);
  });

  test("refuses cross-origin formaction on submitButton before filling credentials", async () => {
    const { outcome, fixture } = await runSelectorFixtureCase(
      "pw-submit-xorigin-",
      {
        initialStage: "form",
        passwordFormAction: "/login",
        submitFormAction: "https://evil.example/steal",
      },
    );
    expect(outcome).toEqual({
      kind: "unexpected-origin",
      detail:
        "Login submit button targets unexpected origin https://evil.example.",
    });
    expect(fixture.fills).toEqual([]);
    expect(fixture.submitClicks).toEqual([]);
  });

  test.each([
    ["mfa", "mfa-wall", "Portal displayed MFA before sign-in."],
    ["captcha", "captcha-wall", "Portal displayed CAPTCHA before sign-in."],
  ] as const)(
    "detects %s wall immediately after clicking alternateSignInButton",
    async (wall, expectedKind, expectedDetail) => {
      const { outcome, fixture } = await runSelectorFixtureCase(
        `pw-alt-${wall}-`,
        {
          initialStage: "chooser",
          postAlternateWall: wall,
          formAppearsAfterAlternate: false,
        },
        { alternateSelector: ".alt-signin" },
      );
      expect(outcome).toEqual({ kind: expectedKind, detail: expectedDetail });
      expect(fixture.alternateClicks).toEqual([0]);
      expect(fixture.fills).toEqual([]);
    },
  );

  test("resolves empty formaction against document URL and relative formaction against baseURI", async () => {
    const emptyFormActionWithCrossBase = await runSelectorFixtureCase(
      "pw-empty-formaction-",
      {
        initialStage: "form",
        baseUri: "https://evil.example/",
        documentUrl: `${portalOriginText}/login`,
        passwordFormAction: `${portalOriginText}/login`,
        submitFormAction: "",
      },
    );
    expect(emptyFormActionWithCrossBase.outcome.kind).toBe("minted");
    expect(emptyFormActionWithCrossBase.fixture.fills).toEqual([
      "#username",
      "#password",
    ]);
    expect(emptyFormActionWithCrossBase.fixture.submitClicks).toEqual([0]);

    const relativeFormActionWithCrossBase = await runSelectorFixtureCase(
      "pw-relative-formaction-",
      {
        initialStage: "form",
        baseUri: "https://evil.example/",
        documentUrl: `${portalOriginText}/login`,
        passwordFormAction: `${portalOriginText}/login`,
        submitFormAction: "submit",
      },
    );
    expect(relativeFormActionWithCrossBase.outcome).toEqual({
      kind: "unexpected-origin",
      detail:
        "Login submit button targets unexpected origin https://evil.example.",
    });
    expect(relativeFormActionWithCrossBase.fixture.fills).toEqual([]);
    expect(relativeFormActionWithCrossBase.fixture.submitClicks).toEqual([]);

    const altEmptyFormAction = await runSelectorFixtureCase(
      "pw-alt-empty-formaction-",
      {
        initialStage: "chooser",
        baseUri: "https://evil.example/",
        documentUrl: `${portalOriginText}/login`,
        passwordFormAction: `${portalOriginText}/login`,
        alternateFormAction: "",
        alternateEnclosingAction: "https://evil.example/ignored",
      },
      { alternateSelector: ".alt-signin" },
    );
    expect(altEmptyFormAction.outcome.kind).toBe("minted");
    expect(altEmptyFormAction.fixture.alternateClicks).toEqual([0]);
  });

  test("refuses hidden same-origin alternate decoy when visible alternate targets cross-origin form", async () => {
    const { outcome, fixture } = await runSelectorFixtureCase(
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
    expect(fixture.alternateClicks).toEqual([]);
  });

  test("returns timeout when aborted during alternateSignInButton transition wait", async () => {
    const { outcome, fixture } = await runSelectorFixtureCase(
      "pw-alt-abort-",
      { initialStage: "chooser", formAppearsAfterAlternate: false },
      {
        alternateSelector: ".alt-signin",
        timeoutMs: 20_000,
        signal: AbortSignal.timeout(80),
      },
    );
    expect(outcome.kind).toBe("timeout");
    expect(fixture.alternateClicks).toEqual([0]);
    expect(fixture.fills).toEqual([]);
  });

  test.each([
    ["mfaMarker", "["],
    ["captchaMarker", "["],
  ] as const)(
    "fails closed with selector-drift before filling when %s selector throws a syntax error",
    async (field, badSelector) => {
      const { outcome, fixture } = await runSelectorFixtureCase(
        `pw-bad-${field}-`,
        {
          initialStage: "form",
          countError: (selector) =>
            selector === badSelector
              ? new Error(
                  `Unexpected token "[" while parsing css selector ${JSON.stringify(badSelector)}`,
                )
              : null,
        },
        { selectorOverrides: { [field]: badSelector } },
      );
      expect(outcome.kind).toBe("selector-drift");
      if (outcome.kind === "selector-drift") {
        expect(outcome.detail).toContain(JSON.stringify(badSelector));
        expect(outcome.detail).toContain("Repair:");
      }
      expect(fixture.fills).toEqual([]);
      expect(fixture.submitClicks).toEqual([]);
    },
  );

  test("fails closed with selector-drift when a post-login marker throws a syntax error", async () => {
    const { outcome } = await runSelectorFixtureCase("pw-bad-post-marker-", {
      initialStage: "form",
      countError: (selector, stage) =>
        stage === "submitted" && selector === "#login-error"
          ? new Error('Unexpected token "[" while parsing css selector "["')
          : null,
    });
    expect(outcome.kind).toBe("selector-drift");
    if (outcome.kind === "selector-drift") {
      expect(outcome.detail).toContain('"#login-error"');
      expect(outcome.detail).toContain("Repair:");
    }
  });

  test("retries past transient navigation context errors while waiting for alternate sign-in form", async () => {
    let transientThrown = false;
    const { outcome, fixture } = await runSelectorFixtureCase(
      "pw-transient-nav-",
      {
        initialStage: "chooser",
        pollsBeforeFormAppears: 1,
        countError: (selector, stage) => {
          if (
            stage === "transitioning" &&
            selector === "#mfa-challenge" &&
            !transientThrown
          ) {
            transientThrown = true;
            return new Error(
              "Execution context was destroyed, most likely because of a navigation.",
            );
          }
          return null;
        },
      },
      { alternateSelector: ".alt-signin" },
    );
    expect(transientThrown).toBe(true);
    expect(outcome.kind).toBe("minted");
    expect(fixture.alternateClicks).toEqual([0]);
    expect(fixture.fills).toEqual(["#username", "#password"]);
  });
});
