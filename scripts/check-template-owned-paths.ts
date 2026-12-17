import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { branchChanges } from "./branch-changes.ts";
import { fullSkillOf, regeneratePointerSkill } from "./pointer-skill.ts";
import { kernelPinRefusalText, resolveKernelPin } from "./pointer-skill-pin.ts";
import { entryRefusalOf, runEntry } from "./refusal-entry.ts";

type OwnedEntries = ReadonlyMap<string, string>;

type InvalidOwnedEntry = {
  readonly path: string;
  readonly type: string;
};

type OwnedRead =
  | { readonly kind: "read"; readonly entries: OwnedEntries }
  | { readonly kind: "missing" }
  | {
      readonly kind: "invalid";
      readonly entries: readonly InvalidOwnedEntry[];
    };

type OwnedEdit = {
  readonly path: string;
  readonly reason: "hand edit" | "beside the upgrade";
};

const surfaceFile = "public-surface.json";
const stampFile = ".template.json";
const stampFiles: readonly string[] = [stampFile, ".cli-design-template.json"];
const ownedField = "templateOwnedPaths";
const hatchPattern = /^Template-owned edit: \S/;
const hatchForm = "Template-owned edit: <reason>";
const writePointerSkills = "--write-pointer-skills";
const pointerSkillPath = /^\.agents\/skills\/[^/]+\/SKILL\.md$/;

type KernelPin =
  | { readonly kind: "read"; readonly commit: string }
  | {
      readonly kind: "unreadable";
      readonly cause: string;
      readonly repair: string;
    };

function kernelPin(root: string): KernelPin {
  let manifest: unknown;
  try {
    manifest = JSON.parse(workingText(root, "package.json") ?? "");
  } catch {
    manifest = undefined;
  }
  const fields =
    typeof manifest === "object" && manifest !== null
      ? Object.entries(manifest)
      : [];
  const pin = resolveKernelPin(new Map(fields));
  return pin.status === "resolved"
    ? { kind: "read", commit: pin.commit }
    : { kind: "unreadable", ...kernelPinRefusalText(pin) };
}

function isPointerSkill(path: string, text: string | undefined): boolean {
  return (
    pointerSkillPath.test(path) &&
    text !== undefined &&
    fullSkillOf(text) !== undefined
  );
}

type PointerSkillEdit = {
  readonly path: string;
  readonly regenerated: string;
};

function judgePointerSkills(input: {
  readonly paths: readonly string[];
  readonly kernelCommit: string;
  readonly baseText: (path: string) => string | undefined;
  readonly workingText: (path: string) => string | undefined;
  readonly fullSkillText: (fullSkill: string) => string | undefined;
}): PointerSkillEdit[] {
  return input.paths.flatMap((path): PointerSkillEdit[] => {
    const base = input.baseText(path) ?? "";
    const fullSkill = fullSkillOf(base);
    const regenerated = regeneratePointerSkill(
      base,
      input.kernelCommit,
      fullSkill === undefined ? undefined : input.fullSkillText(fullSkill),
    );
    return input.workingText(path) === regenerated
      ? []
      : [{ path, regenerated }];
  });
}

function installedText(root: string, path: string): string | undefined {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return undefined;
  }
}

function pointerLines(
  refused: readonly PointerSkillEdit[],
  base: string,
  pin: KernelPin,
  rerun: string,
): string {
  const named = refused
    .map(
      ({ path }) =>
        `${path} is a generated pointer skill and differs from what the Pin regenerates from its ${base} copy: only its Pinned commit, name and description lines may change, and only to what the Pin gives. Never edit it by hand.`,
    )
    .join("\n");
  const repair =
    pin.kind === "read"
      ? `run ${rerun} -- ${writePointerSkills}, which rewrites each file from its ${base} copy and the Pin ${pin.commit}; make any other change upstream in the template.`
      : `${pin.cause}; ${pin.repair}, then run ${rerun} -- ${writePointerSkills}.`;
  return `${named}\nRepair: ${repair} Then run ${rerun} again.\n`;
}

function invalidEntries(field: object): InvalidOwnedEntry[] {
  const invalid: InvalidOwnedEntry[] = [];
  for (const [path, entry] of Object.entries(field))
    if (typeof entry !== "string")
      invalid.push({
        path,
        type:
          entry === null
            ? "null"
            : Array.isArray(entry)
              ? "array"
              : typeof entry,
      });
  return invalid;
}

function ownedEntries(text: string | undefined): OwnedRead {
  if (text === undefined) return { kind: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "missing" };
  }
  const field: unknown = Reflect.get(Object(parsed), ownedField);
  if (typeof field !== "object" || field === null || Array.isArray(field))
    return { kind: "missing" };
  const entries = new Map<string, string>();
  for (const [path, entry] of Object.entries(field))
    if (typeof entry === "string") entries.set(path, entry);
  const invalid = invalidEntries(field);
  if (invalid.length > 0) return { kind: "invalid", entries: invalid };
  return { kind: "read", entries };
}

function invalidOwnedLines(
  source: string,
  invalid: readonly InvalidOwnedEntry[],
  rerun: string,
): string {
  const named = invalid
    .map(
      ({ path, type }) =>
        `${source} has a non-string ${ownedField} entry for ${path} (${type}); this check never drops malformed entries as unowned.`,
    )
    .join("\n");
  return `${named}\nRepair: restore ${surfaceFile} or run the Template upgrade, which writes string mode-and-blob entries for every template-owned file, then run ${rerun} again.\n`;
}

function gitBlobId(bytes: Uint8Array): string {
  return createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex")
    .slice(0, 12);
}

function workingEntry(root: string, path: string): string | undefined {
  const full = join(root, path);
  const stats = lstatSync(full, { throwIfNoEntry: false });
  if (stats === undefined) return undefined;
  if (stats.isSymbolicLink())
    return `120000 ${gitBlobId(new TextEncoder().encode(readlinkSync(full)))}`;
  const mode = (stats.mode & 0o100) === 0 ? "100644" : "100755";
  return `${mode} ${gitBlobId(readFileSync(full))}`;
}

function workingText(root: string, path: string): string | undefined {
  return lstatSync(join(root, path), { throwIfNoEntry: false }) === undefined
    ? undefined
    : readFileSync(join(root, path), "utf8");
}

function revisionOf(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return Reflect.get(Object(JSON.parse(text)), "templateRevision");
  } catch {
    return undefined;
  }
}

function shown(
  git: (...args: readonly string[]) => string,
  tree: string,
  path: string,
): string | undefined {
  return git("ls-tree", "-z", tree, "--", path) === ""
    ? undefined
    : git("show", `${tree}:${path}`);
}

function judgeOwnedEdits(input: {
  readonly changedPaths: readonly string[];
  readonly base: OwnedEntries;
  readonly head: OwnedEntries;
  readonly upgraded: boolean;
  readonly entryAtHead: (path: string) => string | undefined;
}): OwnedEdit[] {
  return input.changedPaths.flatMap((path): OwnedEdit[] => {
    const recorded = input.head.get(path);
    if (recorded === undefined && !input.base.has(path)) return [];
    const rendered =
      input.upgraded &&
      recorded !== input.base.get(path) &&
      input.entryAtHead(path) === recorded;
    if (rendered) return [];
    return [
      {
        path,
        reason:
          input.upgraded && recorded !== input.base.get(path)
            ? "beside the upgrade"
            : "hand edit",
      },
    ];
  });
}

function hatchTaken(root: string, changedPaths: readonly string[]): boolean {
  return changedPaths
    .filter((path) => /^\.changeset\/.+\.md$/.test(path))
    .some((path) => {
      let text: string;
      try {
        text = readFileSync(join(root, path), "utf8");
      } catch {
        return false;
      }
      return text.split("\n").some((line) => hatchPattern.test(line.trim()));
    });
}

function editLine(edit: OwnedEdit): string {
  return edit.reason === "hand edit"
    ? `${edit.path} is template-owned and this branch changes, renames or deletes it by hand.`
    : `${edit.path} is template-owned and this branch changes it to something other than what the template renders at its new ${stampFile} templateRevision.`;
}

function editRepair(
  edits: readonly OwnedEdit[],
  base: string,
  newRevision: unknown,
): string {
  const repairs: string[] = [];
  if (edits.some((edit) => edit.reason === "hand edit"))
    repairs.push(
      `make the fix upstream in the template (file a template issue or handoff) and take it with the next Template upgrade, and restore each file changed by hand with git checkout ${base} -- <path>.`,
    );
  if (edits.some((edit) => edit.reason === "beside the upgrade"))
    repairs.push(
      `take the content the template renders for each file changed beside the upgrade: from the template checkout, rerun bun run upgrade apply --repository <this repository> --to ${String(newRevision)} and keep its copy of that file (in a conflict, take the template's side), never git checkout ${base}, which restores the copy from before the upgrade.`,
    );
  return repairs.join(" Then ");
}

function checkMain(): number {
  const root = process.cwd();
  const base = process.env.BASE ?? "origin/main";
  const rerun = "bun run check:template-owned-paths";
  const head = ownedEntries(workingText(root, surfaceFile));
  if (head.kind === "missing") {
    process.stderr.write(
      `${surfaceFile} records no ${ownedField}, so this check cannot tell which files the template owns; it never reads that as "no template-owned files". Repair: run the Template upgrade, which records them, then run ${rerun} again.\n`,
    );
    return 1;
  }
  if (head.kind === "invalid") {
    process.stderr.write(invalidOwnedLines(surfaceFile, head.entries, rerun));
    return 1;
  }
  const { mergeBase, changedPaths, git } = branchChanges({
    root,
    base,
    rerun,
  });
  const baseOwned = ownedEntries(shown(git, mergeBase, surfaceFile));
  if (baseOwned.kind === "invalid") {
    process.stderr.write(
      invalidOwnedLines(
        `${surfaceFile} at ${mergeBase}`,
        baseOwned.entries,
        rerun,
      ),
    );
    return 1;
  }
  const [newRevision] = stampFiles.flatMap((file) => {
    const revision = revisionOf(workingText(root, file));
    return revision !== undefined &&
      revision !== revisionOf(shown(git, mergeBase, file))
      ? [revision]
      : [];
  });
  const edits = judgeOwnedEdits({
    changedPaths,
    base: baseOwned.kind === "read" ? baseOwned.entries : new Map(),
    head: head.entries,
    upgraded: newRevision !== undefined,
    entryAtHead: (path) => workingEntry(root, path),
  });
  const baseText = (path: string) => shown(git, mergeBase, path);
  const pointers = edits.filter((edit) =>
    isPointerSkill(edit.path, baseText(edit.path)),
  );
  const owned = edits.filter((edit) => !pointers.includes(edit));
  const ownedCode = owned.length > 0 && !hatchTaken(root, changedPaths) ? 1 : 0;
  if (ownedCode !== 0)
    process.stderr.write(
      `${owned.map(editLine).join("\n")}\nRepair: ${editRepair(owned, base, newRevision)} If the edit cannot wait, add a line "${hatchForm}" to this pull request's changeset (bun run --bun changeset add). Then run ${rerun} again.\n`,
    );
  const pin = kernelPin(root);
  const refused =
    pin.kind === "read"
      ? judgePointerSkills({
          paths: pointers.map((edit) => edit.path),
          kernelCommit: pin.commit,
          baseText,
          workingText: (path) => workingText(root, path),
          fullSkillText: (fullSkill) => installedText(root, fullSkill),
        })
      : pointers.map((edit) => ({ path: edit.path, regenerated: "" }));
  if (pin.kind === "read" && process.argv.includes(writePointerSkills)) {
    for (const edit of refused)
      writeFileSync(join(root, edit.path), edit.regenerated);
    return ownedCode;
  }
  if (refused.length === 0) return ownedCode;
  process.stderr.write(pointerLines(refused, base, pin, rerun));
  return 1;
}

if (import.meta.main)
  await runEntry(entryRefusalOf("check:template-owned-paths"), checkMain);
