import { join } from "node:path";
import { contractFor } from "agent-cli-kernel";
import {
  programDetails,
  programsAddon,
} from "agent-cli-kernel/addons/programs";

const helperContract = contractFor({
  cli: "compass-login-helper",
  commands: [],
  installedAddons: ["programs"],
});

type BoundedProcessResult = {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly terminationConfirmed: boolean;
};

type BoundedProcessRequest = {
  readonly executable: string;
  readonly args: readonly string[];
  readonly input?: Uint8Array;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMilliseconds: number;
  readonly shutdownMilliseconds: number;
  readonly outputLimitBytes: number;
  readonly signal: AbortSignal;
};

export function processGroupEnvironment(): Readonly<Record<string, string>> {
  return {
    PATH: `${join("/", "usr", "bin")}:${join("/", "bin")}`,
  };
}

export async function runProcessGroup(
  request: BoundedProcessRequest,
): Promise<BoundedProcessResult> {
  const attached = programsAddon().attach({
    runId: `login-helper-${String(Date.now())}`,
    commandIdentity: "compass-login-helper.process",
    summary: "Run bounded helper process.",
    signal: request.signal,
    now: () => Date.now(),
  });
  try {
    const result = await attached.capability.inspect({
      executable: helperContract.boundary.path(request.executable),
      args: request.args,
      ...(request.input === undefined ? {} : { input: request.input }),
      environment: request.env ?? processGroupEnvironment(),
      timeoutMilliseconds: request.timeoutMilliseconds,
      shutdownMilliseconds: request.shutdownMilliseconds,
      outputLimitBytes: request.outputLimitBytes,
    });
    const details = programDetails(result);
    return {
      exitCode: result.exitCode,
      signalCode: details?.signal ?? null,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: details?.stdoutTruncated ?? result.outputTruncated,
      stderrTruncated: details?.stderrTruncated ?? result.outputTruncated,
      timedOut: details?.timedOut ?? false,
      aborted: request.signal.aborted,
      terminationConfirmed: result.terminationConfirmed,
    };
  } finally {
    await attached.settle(request.shutdownMilliseconds);
  }
}
