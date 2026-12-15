import { createHash } from "node:crypto";

type Found = {
  readonly before: readonly string[];
  readonly block: readonly string[];
  readonly after: readonly string[];
};

export function startBlockMarker(name: string): string {
  return `<!-- BEGIN:${name} -->`;
}

export function endMarker(name: string): string {
  return `<!-- END:${name} -->`;
}

function withoutReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function lineIndexes(lines: readonly string[], marker: string): number[] {
  return lines.flatMap((line, index) =>
    withoutReturn(line) === marker ? [index] : [],
  );
}

function find(text: string, name: string): Found | string {
  const lines = text.split("\n");
  const begin = startBlockMarker(name);
  const end = endMarker(name);
  const begins = lineIndexes(lines, begin);
  const ends = lineIndexes(lines, end);
  const start = begins[0];
  const stop = ends[0];
  if (
    begins.length !== 1 ||
    ends.length !== 1 ||
    start === undefined ||
    stop === undefined
  )
    return `The ${name} block needs exactly one whole line ${begin} and one whole line ${end}, and has ${begins.length} and ${ends.length}. Repair: restore the block; put repository rules outside it.`;
  if (stop < start)
    return `The ${name} block ends before it begins. Repair: restore the block; put repository rules outside it.`;
  return {
    before: lines.slice(0, start),
    block: lines.slice(start, stop + 1).map(withoutReturn),
    after: lines.slice(stop + 1),
  };
}

export function markedBlockOf(text: string, name: string): string {
  const found = find(text, name);
  if (typeof found === "string") throw new Error(found);
  return found.block.join("\n");
}

export function markedBlockRecord(block: string): string {
  return createHash("sha256").update(block).digest("hex");
}

export function markedBlockProblems(
  text: string,
  name: string,
  recordedSha256: string,
): string[] {
  const found = find(text, name);
  if (typeof found === "string") return [found];
  return markedBlockRecord(found.block.join("\n")) === recordedSha256
    ? []
    : [
        `The ${name} block differs from the block recorded for it. Repair: restore the block; put repository rules outside it.`,
      ];
}

export function replaceMarkedBlock(
  text: string,
  name: string,
  block: string,
): string {
  const lines = block.split("\n");
  if (
    withoutReturn(lines[0] ?? "") !== startBlockMarker(name) ||
    withoutReturn(lines.at(-1) ?? "") !== endMarker(name) ||
    lineIndexes(lines, startBlockMarker(name)).length !== 1 ||
    lineIndexes(lines, endMarker(name)).length !== 1
  )
    throw new Error(
      `The block to write is not one ${name} block. Repair: pass the whole block, from ${startBlockMarker(name)} to ${endMarker(name)}.`,
    );
  const found = find(text, name);
  if (typeof found === "string") throw new Error(found);
  return [...found.before, ...lines, ...found.after].join("\n");
}
