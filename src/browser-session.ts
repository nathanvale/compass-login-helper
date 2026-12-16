import type { Route } from "playwright-core";

export type BrowserProcess = {
  readonly pid: number | undefined;
  readonly isAlive: () => boolean;
  readonly kill: (signal: NodeJS.Signals) => void;
};

type BrowserSessionCookie = {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
};

export type BrowserSessionLocator = {
  nth(index: number): BrowserSessionLocator;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  evaluate<Result>(
    pageFunction: (element: {
      readonly ownerDocument: {
        readonly baseURI: string;
        readonly URL: string;
      } | null;
      readonly form?: {
        getAttribute(name: string): string | null;
      } | null;
      hasAttribute(name: string): boolean;
      getAttribute(name: string): string | null;
      closest(
        selector: string,
      ): { getAttribute(name: string): string | null } | null;
    }) => Result,
  ): Promise<Result>;
  fill(value: string, options?: { readonly timeout?: number }): Promise<void>;
  click(options?: { readonly timeout?: number }): Promise<void>;
};

type BrowserWebSocketRoute = {
  url(): string;
  close(options?: {
    readonly code?: number;
    readonly reason?: string;
  }): Promise<void>;
  connectToServer(): unknown;
};

export type BrowserSessionHost = {
  url(): string;
  goto(
    url: string,
    options?: {
      readonly waitUntil?: "domcontentloaded";
      readonly timeout?: number;
    },
  ): Promise<unknown>;
  locator(selector: string): BrowserSessionLocator;
  waitForLoadState(
    state?: "networkidle",
    options?: { readonly timeout?: number },
  ): Promise<void>;
  mainFrame(): unknown;
};

export type BrowserSession = {
  pages(): BrowserSessionHost[];
  newPage(): Promise<BrowserSessionHost>;
  route(
    url: string,
    handler: (route: Route) => Promise<void>,
  ): Promise<unknown>;
  routeWebSocket?(
    url: string,
    handler: (ws: BrowserWebSocketRoute) => Promise<void> | void,
  ): Promise<void>;
  cookies(urls?: string | string[]): Promise<BrowserSessionCookie[]>;
  close(): Promise<void>;
  browser(): unknown;
};

type PersistentContextLaunchOptions = {
  readonly executablePath: string;
  readonly headless: boolean;
  readonly chromiumSandbox: boolean;
  readonly ignoreHTTPSErrors: boolean;
  readonly serviceWorkers: "block";
  readonly env: Readonly<Record<string, string>>;
  readonly args: string[];
  readonly handleSIGINT: boolean;
  readonly handleSIGTERM: boolean;
  readonly handleSIGHUP: boolean;
  readonly timeout: number;
};

export type BrowserSessionLoader = (
  userDataDir: string,
  options: PersistentContextLaunchOptions,
) => Promise<BrowserSession>;

export type BrowserOriginGuard = {
  blockedCrossOrigin: string | null;
  blockedCrossOriginPost: string | null;
};

export function readBrowserOrigin(urlText: string): string | null {
  try {
    return new URL(urlText).origin;
  } catch {
    return null;
  }
}

function isAllowedRequestUrl(urlText: string, allowedOrigin: string): boolean {
  if (urlText === "about:blank") return true;
  return readBrowserOrigin(urlText) === allowedOrigin;
}

function isAllowedWebSocketUrl(
  urlText: string,
  allowedOrigin: string,
): boolean {
  const origin = readBrowserOrigin(urlText);
  if (origin === null) return false;
  return (
    origin === allowedOrigin ||
    origin === allowedOrigin.replace(/^https:/, "wss:")
  );
}

export async function guardBrowserSession(
  context: BrowserSession,
  page: BrowserSessionHost,
  allowedOrigin: string,
  guard: BrowserOriginGuard,
): Promise<void> {
  await context.route("**/*", async (route: Route): Promise<void> => {
    const req = route.request();
    const urlText = req.url();
    if (isAllowedRequestUrl(urlText, allowedOrigin)) {
      await route.continue();
      return;
    }
    const blockedOrigin = readBrowserOrigin(urlText) ?? "unknown";
    if (req.method().toUpperCase() === "POST")
      guard.blockedCrossOriginPost = blockedOrigin;
    else if (req.isNavigationRequest() && req.frame() === page.mainFrame())
      guard.blockedCrossOrigin = blockedOrigin;
    await route.abort("blockedbyclient");
  });
  await context.routeWebSocket?.("**/*", (ws: BrowserWebSocketRoute): void => {
    if (!isAllowedWebSocketUrl(ws.url(), allowedOrigin)) {
      guard.blockedCrossOrigin = readBrowserOrigin(ws.url()) ?? "unknown";
      void ws
        .close({ code: 1008, reason: "Cross-origin WebSocket blocked" })
        .catch(() => undefined);
    } else {
      ws.connectToServer();
    }
  });
}

export function readBrowserProcess(
  context: BrowserSession,
): BrowserProcess | null {
  const browser: unknown = context.browser();
  if (typeof browser !== "object" || browser === null) return null;
  const getProcess: unknown = Reflect.get(browser, "process");
  if (typeof getProcess !== "function") return null;
  const candidate: unknown = Reflect.apply(getProcess, browser, []);
  if (typeof candidate !== "object" || candidate === null) return null;
  const killMethod: unknown = Reflect.get(candidate, "kill");
  if (typeof killMethod !== "function") return null;
  const rawPid: unknown = Reflect.get(candidate, "pid");
  const pid =
    typeof rawPid === "number" && Number.isSafeInteger(rawPid) && rawPid > 0
      ? rawPid
      : undefined;
  return {
    pid,
    isAlive(): boolean {
      const exitCode: unknown = Reflect.get(candidate, "exitCode");
      const signalCode: unknown = Reflect.get(candidate, "signalCode");
      return exitCode === null && signalCode === null;
    },
    kill(signal: NodeJS.Signals): void {
      Reflect.apply(killMethod, candidate, [signal]);
    },
  };
}

export function signalBrowserProcess(
  child: BrowserProcess | null,
  signal: NodeJS.Signals,
): void {
  if (child === null || !child.isAlive()) return;
  const { pid } = child;
  if (pid !== undefined) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      try {
        child.kill(signal);
      } catch {
        return;
      }
      return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    return;
  }
}

type CloseWaitOutcome = "fulfilled" | "rejected" | "timeout";

async function waitForClose(
  task: Promise<void>,
  milliseconds: number,
): Promise<CloseWaitOutcome> {
  let outcome: CloseWaitOutcome = "timeout";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, milliseconds);
      void task.then(
        () => {
          outcome = "fulfilled";
          resolve();
        },
        () => {
          outcome = "rejected";
          resolve();
        },
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return outcome;
}

async function waitForProcessExit(
  browserProcess: BrowserProcess | null,
  milliseconds: number,
): Promise<boolean> {
  if (browserProcess === null || !browserProcess.isAlive()) return true;
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(10, Math.max(1, deadline - Date.now())));
    });
    if (!browserProcess.isAlive()) return true;
  }
  return !browserProcess.isAlive();
}

export async function signalBrowserSession(
  context: BrowserSession,
  browserProcess: BrowserProcess | null,
  shutdownMilliseconds: number,
): Promise<void> {
  const closeTask = context.close();
  void closeTask.catch(() => undefined);
  const initialOutcome = await waitForClose(closeTask, shutdownMilliseconds);
  if (initialOutcome === "fulfilled") return;
  signalBrowserProcess(browserProcess, "SIGTERM");
  const graceMilliseconds = Math.min(
    200,
    Math.max(50, Math.floor(shutdownMilliseconds / 2)),
  );
  if (initialOutcome === "timeout") {
    const afterTerm = await waitForClose(closeTask, graceMilliseconds);
    if (
      afterTerm === "fulfilled" &&
      (browserProcess === null || !browserProcess.isAlive())
    ) {
      return;
    }
    if (afterTerm === "rejected") {
      const exited = await waitForProcessExit(
        browserProcess,
        graceMilliseconds,
      );
      if (exited) return;
    }
  } else {
    const exited = await waitForProcessExit(browserProcess, graceMilliseconds);
    if (exited) return;
  }
  signalBrowserProcess(browserProcess, "SIGKILL");
}
