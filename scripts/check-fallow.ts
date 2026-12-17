import { constants } from "node:os";
import { runEntry } from "./refusal-entry.ts";

const check = "quality:fallow";
const maxReportBytes = 64 * 1024 * 1024;

type Env = Readonly<Record<string, string | undefined>>;

type FallowRun = {
  readonly report: Uint8Array;
  readonly truncated: boolean;
  readonly code: number;
};

async function readReport(
  stream: ReadableStream<Uint8Array>,
): Promise<{ readonly report: Uint8Array; readonly truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let truncated = false;
  for await (const chunk of stream) {
    const room = maxReportBytes - kept;
    if (chunk.byteLength > room) truncated = true;
    if (room > 0) {
      const part = chunk.byteLength <= room ? chunk : chunk.subarray(0, room);
      chunks.push(part);
      kept += part.byteLength;
    }
  }
  return { report: Buffer.concat(chunks), truncated };
}

function exitCodeOf(
  code: number | null,
  signal: NodeJS.Signals | number | null,
): number {
  if (typeof signal === "number") return 128 + signal;
  if (signal !== null) return 128 + constants.signals[signal];
  return code ?? 1;
}

async function runFallow(root: string, env: Env): Promise<FallowRun> {
  const child = Bun.spawn([process.execPath, "run", "--silent", check], {
    cwd: root,
    env: { ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const { report, truncated } = await readReport(child.stdout);
    await child.exited;
    return {
      report,
      truncated,
      code: exitCodeOf(child.exitCode, child.signalCode),
    };
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  }
}

if (import.meta.main)
  await runEntry(
    {
      check,
      repair: `run bun run ${check} again from the repository root; if the same error returns, check what holds or closes Fallow's standard output pipe.`,
    },
    async () => {
      const run = await runFallow(process.cwd(), process.env);
      if (run.code !== 0) {
        await Bun.write(Bun.stdout, run.report);
        if (run.truncated)
          await Bun.write(
            Bun.stderr,
            `${check}: the report passed ${maxReportBytes} bytes and was cut. Repair: run bun run ${check} for the whole report.\n`,
          );
      }
      return run.code;
    },
  );
