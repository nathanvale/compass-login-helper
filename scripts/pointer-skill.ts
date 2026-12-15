const fullSkillLine = /^Full skill: `([^`\n]+)`$/m;
const pinnedCommitLine = /^Pinned commit: `([^`\n]*)`$/m;

export function fullSkillOf(text: string): string | undefined {
  return fullSkillLine.exec(text)?.[1];
}

function frontmatterLine(text: string, label: string): string | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (block === undefined) return undefined;
  return new RegExp(`^${label}: (.*)$`, "m").exec(block)?.[1];
}

function replaceFrontmatterLine(
  text: string,
  label: string,
  value: string,
): string {
  return text.replace(/^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/, (block) =>
    block.replace(
      new RegExp(`^${label}: .*$`, "m"),
      () => `${label}: ${value}`,
    ),
  );
}

export function regeneratePointerSkill(
  text: string,
  kernelCommit: string,
  fullSkillText: string | undefined,
): string {
  let next = text.replace(
    pinnedCommitLine,
    () => `Pinned commit: \`${kernelCommit}\``,
  );
  if (fullSkillText === undefined) return next;
  for (const label of ["name", "description"] as const) {
    const expected = frontmatterLine(fullSkillText, label);
    if (expected !== undefined)
      next = replaceFrontmatterLine(next, label, expected);
  }
  return next;
}
