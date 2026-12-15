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

type BrowserSessionLocator = {
  first(): BrowserSessionLocator;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  getAttribute(name: string): Promise<string | null>;
  fill(value: string, options?: { readonly timeout?: number }): Promise<void>;
  click(options?: { readonly timeout?: number }): Promise<void>;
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
  unroute(
    url: string,
    handler?: (route: Route) => Promise<void>,
  ): Promise<void>;
  cookies(urls?: string | string[]): Promise<BrowserSessionCookie[]>;
  close(): Promise<void>;
  browser(): unknown;
};

type PersistentContextLaunchOptions = {
  readonly executablePath: string;
  readonly headless: boolean;
  readonly chromiumSandbox?: boolean;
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

async function waitOrTimeout(
  task: Promise<void>,
  milliseconds: number,
): Promise<boolean> {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, milliseconds);
      void task.then(
        () => {
          settled = true;
          resolve();
        },
        () => {
          settled = true;
          resolve();
        },
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return settled;
}

export async function signalBrowserSession(
  context: BrowserSession,
  browserProcess: BrowserProcess | null,
  shutdownMilliseconds: number,
): Promise<void> {
  const closeTask = context.close().catch(() => undefined);
  const closedInTime = await waitOrTimeout(closeTask, shutdownMilliseconds);
  if (closedInTime) return;
  signalBrowserProcess(browserProcess, "SIGTERM");
  const graceMilliseconds = Math.min(
    200,
    Math.max(50, Math.floor(shutdownMilliseconds / 2)),
  );
  const exitedAfterTerm = await waitOrTimeout(closeTask, graceMilliseconds);
  if (!exitedAfterTerm) signalBrowserProcess(browserProcess, "SIGKILL");
}
