type RefusalText = `${string}Repair: ${string}`;

export type EntryRefusal = {
  readonly check: string;
  readonly repair: string;
  readonly exitCode?: number;
  readonly causeWithRepair?: "named" | "as-is";
};

export function entryRefusalOf(check: string): EntryRefusal {
  return {
    check,
    repair: `fetch the base with git fetch origin main, or pass BASE=<commit> that this clone holds, then run bun run ${check} again from the repository root.`,
  };
}

const namedRepair = /Repair: \S/;
const endsSentence = /[.!?]$/;

function hasRepair(text: string): text is RefusalText {
  return namedRepair.test(text);
}

function causeOf(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).trim();
  return text === "" ? "it failed and gave no message" : text;
}

export function refusalOf(error: unknown, refusal: EntryRefusal): RefusalText {
  const cause = causeOf(error);
  if (refusal.causeWithRepair === "as-is" && hasRepair(cause)) return cause;
  const named = cause.startsWith(`${refusal.check}: `)
    ? cause
    : `${refusal.check}: ${cause}`;
  if (hasRepair(named)) return named;
  const stop = endsSentence.test(named) ? "" : ".";
  return `${named}${stop} Repair: ${refusal.repair}`;
}

function refuse(text: RefusalText): void {
  process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
}

export async function runEntry(
  refusal: EntryRefusal,
  main: () => number | Promise<number>,
): Promise<void> {
  try {
    process.exitCode = await main();
  } catch (error) {
    refuse(refusalOf(error, refusal));
    process.exitCode = refusal.exitCode ?? 1;
  }
}
