export type WaitTimers<Timer> = {
  readonly setTimeout: (expire: () => void, milliseconds: number) => Timer;
  readonly clearTimeout: (timer: Timer) => void;
};

export type WaitLimit = {
  readonly limitMilliseconds: number;
  readonly what: string;
};

export type WaitEvents<Value> = readonly [Promise<Value>, ...Promise<Value>[]];

const realTimers: WaitTimers<ReturnType<typeof setTimeout>> = {
  setTimeout: (expire, milliseconds) => setTimeout(expire, milliseconds),
  clearTimeout: (timer) => clearTimeout(timer),
};

export async function boundedWaitWith<Value, Timer>(
  timers: WaitTimers<Timer>,
  events: WaitEvents<Value>,
  limit: WaitLimit,
): Promise<Value> {
  const timer: { held?: Timer } = {};
  const expired = new Promise<never>((_, reject) => {
    timer.held = timers.setTimeout(
      () =>
        reject(
          new Error(
            `${limit.what} did not happen within the bounded wait's limit of ${String(limit.limitMilliseconds)} ms.`,
          ),
        ),
      limit.limitMilliseconds,
    );
  });
  try {
    return await Promise.race([...events, expired]);
  } finally {
    if (timer.held !== undefined) timers.clearTimeout(timer.held);
  }
}

export async function boundedWait<Value>(
  events: WaitEvents<Value>,
  limit: WaitLimit,
): Promise<Value> {
  return await boundedWaitWith(realTimers, events, limit);
}
