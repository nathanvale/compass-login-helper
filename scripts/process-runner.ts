import { constants } from "node:os";
import { ownTools } from "./git-environment.ts";

const defaultGraceMilliseconds = 2_000;
const defaultStreamCloseMilliseconds = 500;
const longestTimerMilliseconds = 2_147_483_647;
// Platform: POSIX keeps a group id while any member lives. ESRCH: every member is
// reaped. EPERM: macOS answers it when every member left is a zombie.
const groupGone = new Set<unknown>(["ESRCH", "EPERM"]);

const liveGroups = new Map<number, Promise<unknown>>();

function signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL" | 0): boolean {
  try {
    return !process.kill(-pid, signal);
  } catch (error) {
    if (groupGone.has(Reflect.get(Object(error), "code"))) return true;
    throw error;
  }
}

function holdGroup(pid: number, finished: Promise<unknown>): void {
  liveGroups.set(pid, finished);
  const release = () => {
    if (liveGroups.get(pid) === finished && signalGroup(pid, 0))
      liveGroups.delete(pid);
  };
  finished.then(release, release).catch(() => {});
}

export async function stopLiveGroups(
  graceMilliseconds: number = defaultGraceMilliseconds,
): Promise<void> {
  for (const [pid] of liveGroups)
    if (signalGroup(pid, 0)) liveGroups.delete(pid);
  const held = [...liveGroups];
  for (const [pid] of held) signalGroup(pid, "SIGTERM");
  if (graceMilliseconds > 0)
    await waitWithinBound(
      Promise.all(held.map(([, finished]) => finished)),
      graceMilliseconds,
    );
  for (const [pid] of liveGroups) signalGroup(pid, "SIGKILL");
}

export type StreamName = "stdout" | "stderr";

export type Finished =
  | {
      readonly kind: "exited";
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number;
      readonly signalCode: NodeJS.Signals | number | null;
      readonly timedOut: boolean;
    }
  | {
      readonly kind: "stream-error";
      readonly stream: StreamName;
      readonly error: unknown;
      readonly stdout: string;
      readonly stderr: string;
    };

export type Child = {
  readonly pid: number;
  readonly signal: (signal: "SIGTERM" | "SIGINT" | "SIGHUP") => void;
  readonly stop: () => void;
  readonly finished: Promise<Finished>;
};

export function streamErrorMessage(
  finished: Extract<Finished, { readonly kind: "stream-error" }>,
): string {
  const detail =
    finished.error instanceof Error
      ? finished.error.message
      : String(finished.error);
  return `failed while reading ${finished.stream}: ${detail}. Repair: rerun; if it repeats, check what holds or closes the child's pipes.`;
}

export type ChildProcess = {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly kill: (signal?: NodeJS.Signals | number) => void;
};

export type SpawnChild = (
  argv: readonly string[],
  options: {
    readonly cwd?: string | undefined;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly stdout: "pipe";
    readonly stderr: "pipe";
    readonly detached: boolean;
    readonly stdin?: ChildInput;
  },
) => ChildProcess;

export type ChildInput = Uint8Array | ReadableStream<Uint8Array>;

export type ChildOptions = {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ownGroup?: boolean;
  readonly limitMilliseconds?: number | undefined;
  readonly graceMilliseconds?: number;
  readonly streamCloseMilliseconds?: number;
};

export type StartChildOptions = ChildOptions & {
  readonly spawn?: SpawnChild | undefined;
  readonly input?: ChildInput | undefined;
  readonly outputLimitBytes?: number | undefined;
  readonly onOutput?:
    | ((stream: StreamName, chunk: Uint8Array) => void)
    | undefined;
};

export function startChild(
  argv: readonly string[],
  options: StartChildOptions = {},
): Child {
  const { cwd, env = ownTools(process.env), ownGroup = true } = options;
  const { spawn, input, outputLimitBytes, onOutput } = options;
  refuseLimit("startChild", "outputLimitBytes", outputLimitBytes);
  const spawnOptions = {
    ...(cwd === undefined ? {} : { cwd }),
    ...(input === undefined ? {} : { stdin: input }),
    env: { ...env },
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
  } as const;
  const child: ChildProcess =
    spawn === undefined
      ? Bun.spawn([...argv], spawnOptions)
      : spawn([...argv], spawnOptions);
  const ladder = stopLadder(child, options);
  const { stop } = ladder;
  const watch = { limitBytes: outputLimitBytes, onOutput, onStop: stop };
  const out = collectStream(child.stdout, "stdout", watch);
  const err = collectStream(child.stderr, "stderr", watch);
  const finished = settle(child, [out, err], ladder);
  if (ownGroup) holdGroup(child.pid, finished);
  return {
    pid: child.pid,
    signal: (signal) => child.kill(signal),
    stop,
    finished,
  };
}

export async function runWithOwnTools(
  argv: readonly string[],
  cwd: string,
  tracker: { stop?: () => void },
  {
    limitMilliseconds,
    without = [],
    overrides = {},
  }: {
    readonly limitMilliseconds?: number | undefined;
    readonly without?: readonly string[] | undefined;
    readonly overrides?: Readonly<Record<string, string>> | undefined;
  } = {},
) {
  const child = startChild(argv, {
    cwd,
    env: {
      ...Object.fromEntries(
        Object.entries(ownTools(process.env)).filter(
          ([name]) => !without.includes(name),
        ),
      ),
      ...overrides,
    },
    limitMilliseconds,
  });
  tracker.stop = child.stop;
  try {
    const { stdout, stderr, ...outcome } = await child.finished;
    return { ...outcome, output: stdout + stderr };
  } finally {
    delete tracker.stop;
  }
}

type StreamStatus =
  | { readonly kind: "open" }
  | { readonly kind: "closed" }
  | { readonly kind: "error"; readonly error: unknown };

type CollectedStream = {
  readonly closed: Promise<void>;
  readonly cancel: () => void;
  readonly status: () => StreamStatus;
  readonly text: () => string;
};

type OutputWatch = {
  readonly limitBytes?: number | undefined;
  readonly onOutput?: StartChildOptions["onOutput"];
  readonly onStop?: () => void;
};

function collectStream(
  stream: ReadableStream<Uint8Array>,
  name: StreamName = "stderr",
  { limitBytes = Infinity, onOutput, onStop }: OutputWatch = {},
): CollectedStream {
  const chunks: Uint8Array[] = [];
  let status: StreamStatus = { kind: "open" };
  let cancelled = false;
  let reading = true;
  let bytes = 0;
  const watching = new Set<Promise<unknown>>();
  const reader = stream.getReader();
  const fail = (error: unknown) => {
    if (status.kind !== "open") return;
    status = { kind: "error", error };
    onStop?.();
  };
  const take = (chunk: Uint8Array) => {
    bytes += chunk.byteLength;
    if (bytes > limitBytes) fail(overLimit(limitBytes));
    if (status.kind === "open") chunks.push(chunk);
    if (onOutput === undefined) return;
    const held: Promise<unknown> = Promise.try(() => onOutput(name, chunk))
      .catch(fail)
      .finally(() => watching.delete(held));
    watching.add(held);
  };
  const closed = (async (): Promise<void> => {
    try {
      for (
        let next = await reader.read();
        !next.done;
        next = await reader.read()
      )
        take(next.value);
      await Promise.all(watching);
      if (status.kind === "open") status = { kind: "closed" };
    } catch (error) {
      if (status.kind === "open")
        status = cancelled ? { kind: "closed" } : { kind: "error", error };
    } finally {
      reading = false;
      reader.releaseLock();
    }
  })();
  return {
    closed,
    cancel: () => {
      if (!reading || cancelled) return;
      cancelled = true;
      void reader.cancel().catch(() => {});
    },
    status: () => status,
    text: () => new TextDecoder().decode(Buffer.concat(chunks)),
  };
}

async function waitWithinBound(
  work: Promise<unknown>,
  boundMilliseconds: number,
): Promise<boolean> {
  if (boundMilliseconds <= 0) return false;
  const bound = Promise.withResolvers<boolean>();
  const timer = setTimeout(bound.resolve, boundMilliseconds, false);
  try {
    return await Promise.race([work.then(() => true), bound.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function finishFromStreams(
  out: CollectedStream | undefined,
  err: CollectedStream,
  exitCode: number,
  signalCode: NodeJS.Signals | number | null,
  timedOut: boolean,
): Finished {
  const stdout = out?.text() ?? "";
  const stderr = err.text();
  for (const [stream, status] of [
    ["stdout", out?.status()],
    ["stderr", err.status()],
  ] as const)
    if (status?.kind === "error")
      return {
        kind: "stream-error",
        stream,
        error: status.error,
        stdout,
        stderr,
      };
  return { kind: "exited", stdout, stderr, exitCode, signalCode, timedOut };
}

function signalNumber(signal: NodeJS.Signals | number | null): number {
  return typeof signal === "string" ? constants.signals[signal] : (signal ?? 0);
}

function refuseLimit(form: string, name: string, value?: number, least = 0) {
  if (value === undefined || (Number.isSafeInteger(value) && value >= least))
    return;
  throw new RangeError(
    `${form} was given ${name} ${value}. Repair: pass a whole number, ${least} or more.`,
  );
}

function overLimit(limitBytes: number): Error {
  return new Error(
    `it passed the ${limitBytes}-byte output limit, so the child was stopped. Repair: make the child write less, or raise outputLimitBytes`,
  );
}

export type ChildWaitOptions = Pick<
  ChildOptions,
  "cwd" | "env" | "ownGroup"
> & {
  readonly input?: Uint8Array | undefined;
  readonly limitMilliseconds: number;
  readonly outputLimitBytes: number;
};

export function runChildAndWait(
  argv: readonly string[],
  {
    cwd,
    env = ownTools(process.env),
    ownGroup = true,
    input,
    limitMilliseconds,
    outputLimitBytes,
  }: ChildWaitOptions,
): Finished {
  refuseLimit("runChildAndWait", "limitMilliseconds", limitMilliseconds, 1);
  refuseLimit("runChildAndWait", "outputLimitBytes", outputLimitBytes);
  const run = Bun.spawnSync([...argv], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...env },
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
    timeout: Math.min(limitMilliseconds, longestTimerMilliseconds),
    killSignal: "SIGKILL",
    maxBuffer: Math.max(outputLimitBytes, 1),
  });
  if (ownGroup) signalGroup(run.pid, "SIGKILL");
  const stdout = run.stdout.subarray(0, outputLimitBytes).toString();
  const stderr = run.stderr.subarray(0, outputLimitBytes).toString();
  const error = overLimit(outputLimitBytes);
  if (run.stdout.length > outputLimitBytes)
    return { kind: "stream-error", stream: "stdout", error, stdout, stderr };
  if (run.stderr.length > outputLimitBytes)
    return { kind: "stream-error", stream: "stderr", error, stdout, stderr };
  const signalCode = run.signalCode ?? null;
  const exitCode = run.exitCode ?? 128 + signalNumber(signalCode);
  const timedOut = run.exitedDueToTimeout === true;
  return { kind: "exited", stdout, stderr, exitCode, signalCode, timedOut };
}

function ignoreStdinFailure(operation: () => unknown): void {
  void Promise.try(operation).catch(() => {});
}

export type ChildSession = {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly write: (chunk: string | Uint8Array) => void;
  readonly endInput: () => void;
  readonly stop: () => void;
  readonly finished: Promise<Finished>;
};

function stopLadder(
  child: Pick<ChildProcess, "pid" | "kill">,
  {
    ownGroup = true,
    limitMilliseconds,
    graceMilliseconds = defaultGraceMilliseconds,
    streamCloseMilliseconds = defaultStreamCloseMilliseconds,
  }: ChildOptions,
) {
  const send = (signal: "SIGTERM" | "SIGKILL") =>
    ownGroup ? signalGroup(child.pid, signal) : child.kill(signal);
  const state = {
    stopped: false,
    settled: false,
    timedOut: false,
  };
  const requested = Promise.withResolvers<void>();
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (state.stopped || state.settled) return;
    state.stopped = true;
    requested.resolve();
    if (graceMilliseconds <= 0) return send("SIGKILL");
    send("SIGTERM");
    escalation = setTimeout(() => send("SIGKILL"), graceMilliseconds);
  };
  const limit =
    limitMilliseconds === undefined
      ? undefined
      : setTimeout(() => {
          state.timedOut = true;
          stop();
        }, limitMilliseconds);
  return {
    state,
    stop,
    send,
    ownGroup,
    streamCloseMilliseconds,
    requested: requested.promise,
    clearLimit: () => clearTimeout(limit),
    clear: () => {
      clearTimeout(limit);
      clearTimeout(escalation);
    },
  };
}

async function settle(
  child: Pick<ChildProcess, "exited" | "signalCode">,
  [out, err]: readonly [CollectedStream | undefined, CollectedStream],
  ladder: ReturnType<typeof stopLadder>,
): Promise<Finished> {
  const streams = out === undefined ? [err] : [out, err];
  const closed = Promise.all(streams.map((stream) => stream.closed));
  try {
    await Promise.race([
      Promise.all([closed, child.exited]),
      ladder.requested.then(() => child.exited),
    ]);
    ladder.clearLimit();
    if (ladder.state.stopped && ladder.ownGroup) ladder.send("SIGKILL");
    if (
      ladder.state.stopped &&
      !(await waitWithinBound(closed, ladder.streamCloseMilliseconds))
    )
      for (const stream of streams) stream.cancel();
    return finishFromStreams(
      out,
      err,
      await child.exited,
      child.signalCode,
      ladder.state.timedOut,
    );
  } finally {
    ladder.state.settled = true;
    for (const stream of streams) stream.cancel();
    ladder.clear();
  }
}

export type ChildSessionOptions = ChildOptions;

export function startChildSession(
  argv: readonly string[],
  options: ChildSessionOptions = {},
): ChildSession {
  const { cwd, env = ownTools(process.env), ownGroup = true } = options;
  const child = Bun.spawn([...argv], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
  });
  const ladder = stopLadder(child, options);
  const { stop } = ladder;
  const err = collectStream(child.stderr);
  const finished = settle(child, [undefined, err], ladder);
  if (ownGroup) holdGroup(child.pid, finished);
  return {
    pid: child.pid,
    stdout: child.stdout,
    write: (chunk) => {
      ignoreStdinFailure(() => child.stdin.write(chunk));
      ignoreStdinFailure(() => child.stdin.flush());
    },
    endInput: () => {
      ignoreStdinFailure(() => child.stdin.end());
    },
    stop,
    finished,
  };
}
