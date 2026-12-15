import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { glossaryFilesFor } from "./glossary-map.ts";
import { stagedEnvironment } from "./git-environment.ts";
import { splitWords } from "./surface-match.ts";

export const recordedHitsFile = "recorded-hits/names-check.json";
export const recordedUnusedTermsFile = "recorded-hits/unused-terms.json";
const notReadAsUse = new Set([
  "GLOSSARY.md",
  "GLOSSARY-MAP.md",
  recordedUnusedTermsFile,
  "tests/template/names-check/shared-tool-words.txt",
  "glossary-ownership.json",
]);
const avoidLabel = "_Avoid_:";

export type Glossary = {
  readonly terms: readonly {
    readonly name: string;
    readonly avoid: readonly string[];
    readonly source: string;
    readonly folder: string;
  }[];
  readonly qualify: readonly string[];
  readonly qualifyTerms: ReadonlyMap<string, readonly string[]>;
};

export type RecordedHit = {
  readonly path: string;
  readonly word: string;
  readonly reason: string;
  readonly declaration?: string;
};
export type RecordedUnusedTerm = {
  readonly term: string;
  readonly reason: string;
  readonly ticket: string;
};
export type NameHit = {
  readonly path: string;
  readonly word: string;
  readonly problem: string;
  readonly rule: "Avoid" | "Qualify";
};
export type PublicDeclaration = {
  readonly path: string;
  readonly line: number;
  readonly name: string;
  readonly declaration: string;
};
export type PublicDeclarationHit = PublicDeclaration & {
  readonly hit: NameHit;
};
function wordsIn(list: string): string[] {
  return list
    .split(",")
    .map((word) => word.trim())
    .filter((word) => word !== "");
}
function listAfter(label: string, line: string): string[] | undefined {
  if (!line.startsWith(label)) return undefined;
  return wordsIn(line.slice(label.length));
}
const note = /\([^()]*\)/g;
const noteMark = "\0";

function enforcedAvoidWords(
  line: string,
  term: string,
  source: string,
): string[] {
  if (!line.startsWith(avoidLabel)) return [];
  const marked = line.slice(avoidLabel.length).replace(note, noteMark);
  if (/[()]/.test(marked))
    throw new Error(
      `${source}: the Avoid line for "${term}" has a parenthesis with no partner, so the words its note covers cannot be told. Repair: close each note, and put no note inside another.`,
    );
  const entries = marked.split(";").flatMap((run) => {
    const words = run.split(",");
    const lastNoted = words.findLastIndex((word) => word.includes(noteMark));
    return wordsIn(words.slice(lastNoted + 1).join(","));
  });
  const unreadable = entries.find((word) => !/[a-zA-Z0-9]/.test(word));
  if (unreadable !== undefined)
    throw new Error(
      `${source}: the Avoid line for "${term}" has unreadable entry "${unreadable}" with no ASCII letters or digits. Repair: use ASCII letters or digits, or remove it.`,
    );
  return entries;
}

function allAvoidWords(line: string): string[] {
  if (!line.startsWith(avoidLabel)) return [];
  return line
    .slice(avoidLabel.length)
    .replace(note, "")
    .split(/[;,]/)
    .flatMap((part) => {
      const words = wordsOf(part);
      return words.length === 1 && words[0] !== undefined ? [words[0]] : [];
    });
}

function addQualifyWords(
  byWord: Map<string, string[]>,
  words: readonly string[],
  termName: string,
): void {
  for (const word of words) {
    const existing = byWord.get(word) ?? [];
    if (!existing.includes(termName)) existing.push(termName);
    byWord.set(word, existing);
  }
}

type GlossaryTerm = {
  name: string;
  avoid: string[];
  source: string;
  folder: string;
};

function folderOf(source: string): string {
  const folder = dirname(source);
  return folder === "." ? "" : folder;
}

function readGlossaryLine(
  line: string,
  source: string,
  terms: GlossaryTerm[],
  qualify: string[],
  termsByWord: Map<string, string[]>,
): void {
  const heading = /^\*\*(.+)\*\*:$/.exec(line)?.[1];
  if (heading !== undefined) {
    terms.push({
      name: heading,
      avoid: [],
      source,
      folder: folderOf(source),
    });
    addQualifyWords(termsByWord, wordsOf(heading), heading);
  }
  const term = terms.at(-1);
  if (term !== undefined) {
    term.avoid.push(...enforcedAvoidWords(line, term.name, source));
    addQualifyWords(termsByWord, allAvoidWords(line), term.name);
  }
  qualify.push(...(listAfter("_Qualify_:", line) ?? []));
}

function qualifyTermsOf(
  qualify: readonly string[],
  termsByWord: ReadonlyMap<string, readonly string[]>,
): Map<string, readonly string[]> {
  const qualifyTerms = new Map<string, readonly string[]>();
  for (const word of qualify) {
    const matches = termsByWord.get(word);
    if (matches !== undefined && matches.length > 0)
      qualifyTerms.set(word, matches);
  }
  return qualifyTerms;
}

const termHeading = /^\*\*(.+)\*\*:$/;

export function glossaryLines(text: string): string[] {
  const unfolded: string[] = [];
  let inAvoid = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      inAvoid = false;
      unfolded.push(rawLine);
      continue;
    }
    if (
      inAvoid &&
      !termHeading.test(trimmed) &&
      !trimmed.startsWith(avoidLabel) &&
      !trimmed.startsWith("_Qualify_:") &&
      !/^#{1,6}\s/.test(trimmed)
    ) {
      unfolded[unfolded.length - 1] = `${unfolded.at(-1)} ${trimmed}`;
      continue;
    }
    inAvoid = rawLine.startsWith(avoidLabel);
    unfolded.push(rawLine);
  }
  return unfolded;
}

export function readGlossary(
  text: string,
  source: string = "GLOSSARY.md",
): Glossary {
  const terms: GlossaryTerm[] = [];
  const qualify: string[] = [];
  const termsByWord = new Map<string, string[]>();
  for (const line of glossaryLines(text))
    readGlossaryLine(line, source, terms, qualify, termsByWord);
  return { terms, qualify, qualifyTerms: qualifyTermsOf(qualify, termsByWord) };
}

export function readOptionalUtf8(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function recordedEntries(
  file: string,
  text: string,
  list: string,
): Map<string, unknown>[] {
  const parsed: unknown = JSON.parse(text);
  const entries: unknown =
    typeof parsed === "object" && parsed !== null
      ? new Map(Object.entries(parsed)).get(list)
      : undefined;
  if (!Array.isArray(entries))
    throw new Error(
      `${file} has no "${list}" array. Repair: add "${list}": [] at its top level.`,
    );
  return entries.map(
    (entry: unknown) =>
      new Map<string, unknown>(
        typeof entry === "object" && entry !== null
          ? Object.entries(entry)
          : [],
      ),
  );
}

function recordedFields(
  file: string,
  text: string,
  list: string,
  keys: readonly string[],
): string[][] {
  return recordedEntries(file, text, list).map((own, index) => {
    const fields = keys.flatMap((key) => {
      const value = own.get(key);
      return typeof value === "string" && value !== "" ? [value] : [];
    });
    if (fields.length !== keys.length)
      throw new Error(
        `${file}: ${list}[${index}] needs a non-empty ${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}. Repair: write each one as a non-empty string.`,
      );
    return fields;
  });
}

export function readRecordedHits(text: string): RecordedHit[] {
  const declarations = recordedEntries(recordedHitsFile, text, "hits").map(
    (entry) => entry.get("declaration"),
  );
  return recordedFields(recordedHitsFile, text, "hits", [
    "path",
    "word",
    "reason",
  ]).map(([path = "", word = "", reason = ""], index) => {
    const declaration = declarations[index];
    if (declaration === undefined) return { path, word, reason };
    if (typeof declaration !== "string" || declaration.trim() === "")
      throw new Error(
        `${recordedHitsFile}: declaration needs a non-empty string. Repair: name the public declaration, or omit declaration for a file or folder hit.`,
      );
    return { path, word, reason, declaration };
  });
}

export function readRecordedUnusedTerms(text: string): RecordedUnusedTerm[] {
  return recordedFields(recordedUnusedTermsFile, text, "terms", [
    "term",
    "reason",
    "ticket",
  ]).map(([term = "", reason = "", ticket = ""]) => ({ term, reason, ticket }));
}

function wordsOf(text: string): string[] {
  return splitWords(text);
}

function sameWord(found: string, word: string): boolean {
  return found === word || found === `${word}s` || found === `${word}es`;
}

function holdsPhrase(words: readonly string[], phrase: readonly string[]) {
  return (
    phrase.length > 0 &&
    words.some((_, start) =>
      phrase.every((word, at) => sameWord(words[start + at] ?? "", word)),
    )
  );
}

export function nameUsesWord(name: string, word: string): boolean {
  const phrase = wordsOf(word);
  return phrase.length > 0 && holdsPhrase(wordsOf(name), phrase);
}

function qualifyRepair(word: string, terms: readonly string[]): string {
  if (terms.length > 0)
    return `Repair: Look in the glossary first; use ${terms.map((term) => `"${term}"`).join(", ")} or add a word that says which ${word} it is.`;
  return `Repair: Look in the glossary first; add a word that says which ${word} it is.`;
}

export function isChangesetMarkdownPath(path: string): boolean {
  const rest = path.endsWith(".md")
    ? path.replace(/^\.changeset\/(?:pre\/)?/, "")
    : "";
  return (
    rest !== "" && rest !== path && !rest.includes("/") && rest !== "README.md"
  );
}
function nearestFolder(path: string, glossary: Glossary): string | undefined {
  const folders = new Set(
    glossary.terms.flatMap(({ folder }) => (folder === "" ? [] : [folder])),
  );
  return [...folders]
    .filter((folder) => path === folder || path.startsWith(`${folder}/`))
    .sort((one, other) => other.length - one.length)[0];
}
export function hitsIn(
  path: string,
  glossary: Glossary,
  declarationName?: string,
): NameHit[] {
  if (
    declarationName === undefined &&
    (isChangesetMarkdownPath(path) ||
      /^config\/rule-docs\/[^/]+\.md$/.test(path))
  )
    return [];
  const name =
    declarationName ?? (path.split("/").at(-1) ?? path).replace(/^\.+/, "");
  const words = wordsOf(name);
  const base = wordsOf(name.split(".")[0] ?? "");
  const nearest = nearestFolder(path, glossary);
  const avoided = glossary.terms.flatMap((term) =>
    (term.folder === "" || term.folder === nearest ? term.avoid : []).flatMap(
      (word) =>
        holdsPhrase(words, wordsOf(word))
          ? [
              {
                path,
                word,
                rule: "Avoid" as const,
                problem: `, which ${term.source} lists under Avoid for "${term.name}". Repair: Look in the glossary first; rename it with "${term.name}".`,
              },
            ]
          : [],
    ),
  );
  const unqualified = glossary.qualify.flatMap((word) =>
    base.length === 1 && sameWord(base[0] ?? "", word)
      ? [
          {
            path,
            word,
            rule: "Qualify" as const,
            problem: ` with no qualifier. ${qualifyRepair(word, glossary.qualifyTerms.get(word) ?? [])}`,
          },
        ]
      : [],
  );
  return [...avoided, ...unqualified];
}

function problemsByKind(
  paths: readonly string[],
  glossary: Glossary,
  recorded: readonly RecordedHit[],
): { fresh: string[]; stale: string[] } {
  recorded = recorded.filter((entry) => entry.declaration === undefined);
  const hits = paths.flatMap((path) => hitsIn(path, glossary));
  const same = (one: NameHit | RecordedHit, other: NameHit | RecordedHit) =>
    one.path === other.path && one.word === other.word;
  const fresh = hits.flatMap((hit) =>
    recorded.some((entry) => same(entry, hit))
      ? []
      : [`${hit.path} uses "${hit.word}"${hit.problem}`],
  );
  const stale = recorded.flatMap((entry) =>
    hits.some((hit) => same(hit, entry))
      ? []
      : [
          `${recordedHitsFile} records "${entry.word}" in ${entry.path}, which no longer occurs. Repair: remove the recorded hit.`,
        ],
  );
  return { fresh, stale };
}

export function newNameProblems(
  paths: readonly string[],
  glossary: Glossary,
  recorded: readonly RecordedHit[],
): string[] {
  return problemsByKind(paths, glossary, recorded).fresh;
}

export function nameProblems(
  paths: readonly string[],
  glossary: Glossary,
  recorded: readonly RecordedHit[],
): string[] {
  const { fresh, stale } = problemsByKind(paths, glossary, recorded);
  return [...fresh, ...stale];
}

const gitMilliseconds = 10_000;

// Platform: a decoder drops a leading byte-order mark unless told to keep it,
// and in a git path name it is a character.
const nameReader = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function gitNames(bytes: Uint8Array, where: string): string {
  try {
    return nameReader.decode(bytes);
  } catch (error) {
    throw new Error(
      `names check: ${where} returned a path that is not valid UTF-8. Repair: rename the path to valid UTF-8 and run the check again.`,
      { cause: error },
    );
  }
}

// Platform: Bun starts a child with the environment the process started with
// unless `env` is given, so a change to process.env reaches git only through it.
function git(root: string, command: readonly string[], env = process.env) {
  const result = Bun.spawnSync(["git", ...command], {
    cwd: root,
    env: stagedEnvironment(root, env),
    stdout: "pipe",
    stderr: "pipe",
    timeout: gitMilliseconds,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout)
    throw new Error(
      `names check: git ${command.join(" ")} did not exit within ${gitMilliseconds} ms. Repair: find what holds git in ${root} (a stale index.lock, a hung hook or a stalled disk), then run the check again. Done when git ${command.join(" ")} exits 0 there.`,
    );
  return result;
}

function gitPaths(
  root: string,
  command: readonly string[],
  env = process.env,
): string[] {
  const listed = git(root, [...command, "-z"], env);
  if (listed.exitCode !== 0)
    throw new Error(
      `git ${command.join(" ")} failed: ${listed.stderr.toString().trim()}`,
    );
  return gitNames(listed.stdout, `git ${command.join(" ")}`)
    .split("\0")
    .filter((path) => path !== "");
}

// Platform: existsSync follows a symlink, so it drops a tracked link whose
// target is missing; lstatSync reads the link itself.
function gitFiles(root: string): string[] {
  return gitPaths(root, ["ls-files"]).filter(
    (path) =>
      lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined,
  );
}

export function stagedNewPaths(root: string, env = process.env): string[] {
  return gitPaths(
    root,
    ["diff", "--cached", "--name-only", "--diff-filter=ACR"],
    env,
  );
}

export function stagedText(root: string, path: string): string {
  const shown = git(root, ["show", `:${path}`]);
  if (shown.exitCode !== 0)
    throw new Error(
      `git has no staged ${path}, so the names check cannot judge a commit by the ${path} it will contain. Repair: stage it with git add ${path}, then run the names check again.`,
    );
  return shown.stdout.toString();
}

export function mergeBaseOf(root: string, revision: string): string {
  const found = git(root, ["merge-base", revision, "HEAD"]);
  if (found.exitCode !== 0)
    throw new Error(
      `git has no common ancestor of ${revision} and HEAD: ${found.stderr.toString().trim()} Repair: run git fetch origin, then give a revision this branch grew from.`,
    );
  return found.stdout.toString().trim();
}

export function textAt(
  root: string,
  revision: string,
  path: string,
  absent = false,
): string | undefined {
  let shown = git(root, ["show", `${revision}:${path}`]);
  if (shown.exitCode !== 0) {
    const tree = new Set(
      gitPaths(root, [
        "ls-tree",
        "-r",
        "--name-only",
        revision,
        dirname(dirname(path)),
      ]),
    );
    const lists = [recordedHitsFile, recordedUnusedTermsFile];
    const earlier = [...tree]
      .filter((file) => basename(file) === basename(path))
      .filter(
        (file) =>
          !lists.includes(path) ||
          lists.every((list) => tree.has(join(dirname(file), basename(list)))),
      );
    if (earlier.length === 0 && absent) return undefined;
    if (earlier.length === 1)
      shown = git(root, ["show", `${revision}:${earlier[0]}`]);
  }
  if (shown.exitCode !== 0)
    throw new Error(
      `git has no ${path} at ${revision}, so the names check cannot compare it with this branch. Repair: give a revision that holds ${path}.`,
    );
  return shown.stdout.toString();
}

export function namesOnPaths(paths: readonly string[]): string[] {
  const names = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let end = 1; end <= parts.length; end += 1)
      names.add(parts.slice(0, end).join("/"));
  }
  return [...names];
}

export function trackedNames(root: string): string[] {
  return namesOnPaths(gitFiles(root)).sort();
}

export function trackedFiles(root: string, staged = false): string[] {
  return staged ? gitPaths(root, ["ls-files"]) : gitFiles(root);
}

export function trackedTexts(root: string): string[] {
  const excluded = new Set([
    ...notReadAsUse,
    ...glossaryFilesFor((path) => readOptionalUtf8(join(root, path))),
  ]);
  return gitFiles(root).flatMap((path) =>
    excluded.has(path) || !lstatSync(join(root, path)).isFile()
      ? []
      : [readFileSync(join(root, path), "utf8")],
  );
}

function pluralOf(word: string): string {
  return /[^aeiou]y$/.test(word)
    ? `(?:${word}|${word.slice(0, -1)}ies)`
    : `${word}(?:e?s)?`;
}

function usePattern(term: string): RegExp {
  const words = wordsOf(term);
  const last = pluralOf(words.pop() ?? "");
  const edge = "[\\p{L}\\p{N}]";
  return new RegExp(
    `(?<!${edge})${[...words, last].join("[\\s_-]*")}(?!${edge})`,
    "iu",
  );
}

function isUsed(term: string, texts: readonly string[]): boolean {
  const use = usePattern(term);
  return texts.some((text) => use.test(text));
}

export function termUseProblems(
  glossary: Glossary,
  texts: readonly string[],
  recorded: readonly RecordedUnusedTerm[],
): string[] {
  const defined = glossary.terms.map(({ name }) => name);
  const awaited = new Set(recorded.map(({ term }) => term));
  const unused = glossary.terms.flatMap(({ name, source }) =>
    awaited.has(name) || isUsed(name, texts)
      ? []
      : [
          `"${name}" appears in no tracked file outside the glossary files. Repair: use it, remove it from ${source}, or record it in ${recordedUnusedTermsFile} with the ticket that will use it.`,
        ],
  );
  const stale = recorded.flatMap(({ term }) => {
    if (!defined.includes(term))
      return [
        `${recordedUnusedTermsFile} records "${term}", which GLOSSARY.md does not define. Repair: remove the entry.`,
      ];
    return isUsed(term, texts)
      ? [
          `${recordedUnusedTermsFile} records "${term}", which a tracked file now uses. Repair: remove the entry.`,
        ]
      : [];
  });
  return [...unused, ...stale];
}

export function declarationHits(
  declarations: readonly PublicDeclaration[],
  glossary: Glossary,
): PublicDeclarationHit[] {
  return declarations.flatMap((declaration) =>
    hitsIn(declaration.path, glossary, declaration.name).map((hit) => ({
      ...declaration,
      hit,
    })),
  );
}

export function gitInNamesCheck(
  root: string,
  command: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
) {
  return git(root, command, env);
}
