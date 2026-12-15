import * as bunTest from "bun:test";
import { afterAll, mock, onTestFinished } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { formatWithOptions } from "node:util";

const heldConsoleMethods = ["log", "info", "debug"] as const;
type HeldConsoleMethod = (typeof heldConsoleMethods)[number];
type HeldConsoleCall = {
  readonly method: HeldConsoleMethod;
  readonly text: string;
};
type AnyFunction = (...args: unknown[]) => unknown;

const heldTestApiKeys = new Set<PropertyKey>([
  "each",
  "only",
  "skip",
  "todo",
  "if",
  "skipIf",
  "todoIf",
  "serial",
  "concurrent",
]);

const testConsole: Console = globalThis.console;
const realConsole: Record<HeldConsoleMethod, AnyFunction> = {
  log: testConsole.log.bind(testConsole),
  info: testConsole.info.bind(testConsole),
  debug: testConsole.debug.bind(testConsole),
};

type HeldTest = {
  readonly name: string;
  readonly calls: HeldConsoleCall[];
  finished: boolean;
};
type TestBodyKind = "test" | "each";

const testApiTargets = new WeakMap<object, object>();
const heldTests = new AsyncLocalStorage<HeldTest>();
const testsWithoutFinishHook = new Set<HeldTest>();
let passedBodyAwaitingAfterEach: HeldTest | undefined;
const bunAfterEach = bunTest.afterEach;
const bunTestFunction = bunTest.test;

const consoleObjectDepth = 2;

function startsWithFormatString(args: readonly unknown[]): boolean {
  return (
    args.length > 1 && typeof args[0] === "string" && args[0].includes("%")
  );
}

function textAtLogTime(args: readonly unknown[]): string {
  const colors = Bun.enableANSIColors;
  if (startsWithFormatString(args))
    return formatWithOptions({ colors }, ...args);
  return args
    .map((arg) =>
      typeof arg === "string"
        ? arg
        : Bun.inspect(arg, { colors, depth: consoleObjectDepth }),
    )
    .join(" ");
}

function replay(calls: readonly HeldConsoleCall[]): void {
  for (const call of calls) realConsole[call.method](call.text);
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, "then") === "function"
  );
}

function applyFunction(
  target: unknown,
  receiver: unknown,
  args: readonly unknown[],
): unknown {
  if (typeof target !== "function") return undefined;
  const result: unknown = Reflect.apply(target, receiver, args);
  return result;
}

function endsWithFunction(bodyLength: number, args: unknown[]): boolean {
  return (
    bodyLength > 0 &&
    bodyLength === args.length &&
    typeof args.at(-1) === "function"
  );
}

function finishOnTimeout(held: HeldTest, finish: () => void): boolean {
  try {
    onTestFinished(finish);
    return true;
  } catch (error) {
    void error;
    testsWithoutFinishHook.add(held);
    return false;
  }
}

function replayTestsThatNeverFinished(): void {
  for (const held of testsWithoutFinishHook) {
    if (held.finished || held.calls.length === 0) continue;
    realConsole.log(
      `Console output held from test "${held.name}", which never finished (it timed out or never settled):`,
    );
    replay(held.calls);
  }
}

function heldTestBody(
  body: unknown,
  kind: TestBodyKind,
  name: string,
): AnyFunction {
  const bodyLength = typeof body === "function" ? body.length : 0;
  function heldBody(this: unknown, ...args: unknown[]): unknown {
    const lastArgumentIsFunction = endsWithFunction(bodyLength, args);
    if (kind === "each" && lastArgumentIsFunction)
      return applyFunction(body, this, args);
    const held: HeldTest = { name, calls: [], finished: false };
    passedBodyAwaitingAfterEach = undefined;
    let runsAlone = false;
    const finish = (passed: boolean) => {
      if (held.finished) return;
      held.finished = true;
      testsWithoutFinishHook.delete(held);
      passedBodyAwaitingAfterEach = passed && runsAlone ? held : undefined;
      if (!passed) replay(held.calls);
    };
    runsAlone = finishOnTimeout(held, () => {
      finish(false);
      if (passedBodyAwaitingAfterEach === held)
        passedBodyAwaitingAfterEach = undefined;
    });
    if (lastArgumentIsFunction) {
      const done = args.at(-1);
      args[args.length - 1] = (error?: unknown) => {
        finish(error === undefined || error === null);
        return applyFunction(done, undefined, [error]);
      };
      return heldTests.run(held, () => applyFunction(body, this, args));
    }
    let returned = false;
    let result: unknown;
    try {
      result = heldTests.run(held, () => applyFunction(body, this, args));
      returned = true;
    } finally {
      if (!returned) finish(false);
    }
    if (!isThenable(result)) {
      finish(true);
      return result;
    }
    return Promise.resolve(result).then(
      (value) => {
        finish(true);
        return value;
      },
      (error: unknown) => {
        finish(false);
        throw error;
      },
    );
  }
  Object.defineProperty(heldBody, "length", { value: bodyLength });
  return heldBody;
}

function replayPassedBodyAfterHookFailure(): void {
  const held = passedBodyAwaitingAfterEach;
  passedBodyAwaitingAfterEach = undefined;
  if (held !== undefined) replay(held.calls);
}

function heldCallbackHook(hook: AnyFunction): AnyFunction {
  return function heldCallback(this: unknown, done: unknown): unknown {
    let returned = false;
    try {
      const result = hook.call(this, (error?: unknown) => {
        if (error !== undefined && error !== null)
          replayPassedBodyAfterHookFailure();
        return applyFunction(done, undefined, [error]);
      });
      returned = true;
      return result;
    } finally {
      if (!returned) replayPassedBodyAfterHookFailure();
    }
  };
}

function heldAfterEachHook(hook: AnyFunction): AnyFunction {
  if (hook.length > 0) return heldCallbackHook(hook);
  return function heldHook(this: unknown): unknown {
    let returned = false;
    let result: unknown;
    try {
      result = hook.call(this);
      returned = true;
    } finally {
      if (!returned) replayPassedBodyAfterHookFailure();
    }
    if (!isThenable(result)) return result;
    return Promise.resolve(result).then(undefined, (error: unknown) => {
      replayPassedBodyAfterHookFailure();
      throw error;
    });
  };
}

function afterEachThatReplaysOnFailure(
  hook: AnyFunction,
  options?: Parameters<typeof bunAfterEach>[1],
): void {
  bunAfterEach(heldAfterEachHook(hook), options);
}

function unwrappedReceiver(receiver: unknown): unknown {
  return typeof receiver === "function"
    ? (testApiTargets.get(receiver) ?? receiver)
    : receiver;
}

function heldTestApi<Api extends object>(api: Api, kind: TestBodyKind): Api {
  const held = new Proxy(api, {
    apply(target, thisArgument, args: unknown[]) {
      const name = typeof args[0] === "string" ? args[0] : "unnamed test";
      const result = applyFunction(
        target,
        unwrappedReceiver(thisArgument),
        args.map((arg) =>
          typeof arg === "function" ? heldTestBody(arg, kind, name) : arg,
        ),
      );
      return typeof result === "function" ? heldTestApi(result, kind) : result;
    },
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (!heldTestApiKeys.has(key) || typeof value !== "function")
        return value;
      return heldTestApi(value, key === "each" ? "each" : kind);
    },
  });
  testApiTargets.set(held, api);
  return held;
}

export function holdTestOutput(): void {
  for (const method of heldConsoleMethods)
    testConsole[method] = (...args: unknown[]) => {
      const held = heldTests.getStore();
      if (held === undefined || held.finished) realConsole[method](...args);
      else held.calls.push({ method, text: textAtLogTime(args) });
    };
  afterAll(replayTestsThatNeverFinished);
  const test = heldTestApi(bunTestFunction, "test");
  void mock.module("bun:test", () => ({
    ...bunTest,
    test,
    it: test,
    afterEach: afterEachThatReplaysOnFailure,
  }));
}
