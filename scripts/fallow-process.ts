export type Env = Readonly<Record<string, string | undefined>>;

const repositoryLocation = new Set(
  "GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX GIT_SUPER_PREFIX GIT_QUARANTINE_PATH".split(
    " ",
  ),
);

export function withoutRepositoryLocation(
  env: Env,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !repositoryLocation.has(name)),
  );
}

type ProcessResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
};

type Milliseconds = number & { readonly __brand: "Milliseconds" };

function isMilliseconds(value: number): value is Milliseconds {
  return Number.isSafeInteger(value) && value > 0;
}

function milliseconds(value: number): Milliseconds {
  if (!isMilliseconds(value))
    throw new RangeError(
      `Expected positive integer milliseconds, got ${value}`,
    );
  return value;
}

// Platform: Fallow audit measured 2026-12-06 on Linux aarch64 14-core container: template cold max 1240 ms (5 runs), generated cold max 218 ms (5 runs); ~48x margin for slow hosted runners and larger repos.
const fallowTimeoutMilliseconds = milliseconds(60_000);
const fallowGraceMilliseconds = milliseconds(2_000);
const fallowTimeoutEnv = "FALLOW_GATE_TIMEOUT_MS";
const maxOutputBytes = 16 * 1024 * 1024;
const groupGone = new Set<unknown>(["ESRCH", "EPERM"]);

type TerminationSignal = "SIGHUP" | "SIGINT" | "SIGTERM";
const terminationSignals: readonly TerminationSignal[] = [
  "SIGHUP",
  "SIGINT",
  "SIGTERM",
];
const signalExitCodes = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
} as const satisfies Record<TerminationSignal, number>;

type StopReason =
  | { readonly kind: "none" }
  | { readonly kind: "timeout" }
  | { readonly kind: "signal"; readonly signal: TerminationSignal };

function parseFallowLimit(
  env: Env,
  makeFailure: (reason: string, repair: string) => Error,
): Milliseconds {
  const raw = env[fallowTimeoutEnv];
  if (raw === undefined || raw === "") return fallowTimeoutMilliseconds;
  const parsed = Number(raw);
  if (!isMilliseconds(parsed))
    throw makeFailure(
      `${fallowTimeoutEnv} must be a positive integer in milliseconds, got "${raw}".`,
      `set ${fallowTimeoutEnv} to a positive integer or unset it, then run the check again.`,
    );
  return parsed;
}

function signalProcessGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!groupGone.has(Reflect.get(Object(error), "code"))) throw error;
  }
}

function collectOutput(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const closed = (async () => {
    for await (const chunk of stream) {
      if (bytes < maxOutputBytes) {
        const room = maxOutputBytes - bytes;
        chunks.push(chunk.byteLength <= room ? chunk : chunk.subarray(0, room));
      }
      bytes += chunk.byteLength;
    }
  })().catch(() => {});
  return {
    closed,
    text: () => new TextDecoder().decode(Buffer.concat(chunks)),
  };
}

export async function runFallowProcess(
  fallow: string,
  tree: string,
  args: readonly string[],
  env: Env,
  makeFailure: (reason: string, repair: string) => Error,
): Promise<ProcessResult> {
  const limitMs = parseFallowLimit(env, makeFailure);
  const graceMs = Math.min(fallowGraceMilliseconds, limitMs);
  const stopState: { current: StopReason } = { current: { kind: "none" } };
  let groupLeader: number | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  let markStopped = () => {};
  const stopRequested = new Promise<void>((resolveStop) => {
    markStopped = resolveStop;
  });
  function signalFallow(signal: "SIGTERM" | "SIGKILL"): void {
    if (groupLeader !== undefined) signalProcessGroup(groupLeader, signal);
  }
  function stopChildGroup(
    reason: Exclude<StopReason, { readonly kind: "none" }>,
  ): void {
    if (stopState.current.kind !== "none") return;
    stopState.current = reason;
    markStopped();
    signalFallow("SIGTERM");
    escalation = setTimeout(() => signalFallow("SIGKILL"), graceMs);
  }
  const signalListeners = terminationSignals.map((signal) => {
    const listener = (): void => stopChildGroup({ kind: "signal", signal });
    process.on(signal, listener);
    return [signal, listener] as const;
  });
  try {
    const child = Bun.spawn([fallow, "audit", ...args], {
      cwd: tree,
      env: { ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    groupLeader = child.pid;
    limitTimer = setTimeout(() => stopChildGroup({ kind: "timeout" }), limitMs);
    const out = collectOutput(child.stdout);
    const err = collectOutput(child.stderr);
    await Promise.race([
      Promise.all([out.closed, err.closed, child.exited]),
      stopRequested.then(() => child.exited),
    ]);
    const reason = stopState.current;
    switch (reason.kind) {
      case "timeout":
        signalProcessGroup(child.pid, "SIGKILL");
        throw makeFailure(
          `fallow audit did not finish within ${limitMs} ms.`,
          "run fallow audit by hand to see where it waits, then run the check again.",
        );
      case "signal":
        signalProcessGroup(child.pid, "SIGKILL");
        return {
          stdout: "",
          stderr: "",
          code: signalExitCodes[reason.signal],
        };
      case "none":
        break;
      default: {
        const unhandled: never = reason;
        throw new Error(`Unexpected stop reason: ${String(unhandled)}`);
      }
    }
    const exitCode = await child.exited;
    if (child.signalCode !== null)
      throw makeFailure(
        `fallow audit stopped on signal ${child.signalCode}.`,
        "run fallow audit by hand, then run the check again.",
      );
    return { stdout: out.text(), stderr: err.text(), code: exitCode };
  } finally {
    clearTimeout(limitTimer);
    clearTimeout(escalation);
    for (const [signal, listener] of signalListeners)
      process.off(signal, listener);
  }
}
