import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";

export const mapFile = "GLOSSARY-MAP.md";
const glossaryFile = /(?:^|\/)GLOSSARY\.md\/*$/;
const termHeading = /^\*\*(.+)\*\*:$/;
const shippedFolder = "generated-repository/";
const linkPattern = /\]\(([^)\s#]+)(?:#([^)\s]*))?[^)\s]*\)/g;
const termLine = /^\*\*(.+)\*\*:$/m;

export function repositoryGlossaryText(
  root: string,
  textOf: (path: string) => string | undefined,
): string {
  const glossary = textOf("GLOSSARY.md") ?? "";
  const optionalText = (path: string): string | undefined => {
    try {
      return textOf(path);
    } catch {
      return undefined;
    }
  };
  const map = optionalText(mapFile);
  if (map === undefined) return glossary;
  const paths = new Set(localLinks(map).map(({ path }) => path));
  return [
    glossary,
    ...[...paths]
      .filter((path) => {
        const within = relative(root, resolve(root, path));
        return (
          path !== "GLOSSARY.md" &&
          /(?:^|\/)GLOSSARY\.md$/.test(path) &&
          within !== ".." &&
          !within.startsWith("../") &&
          !within.startsWith("node_modules/")
        );
      })
      .map((path) => {
        const text = optionalText(path);
        if (text === undefined)
          throw new Error(
            `${mapFile} points to missing glossary ${path}. Repair: restore the glossary or correct its link.`,
          );
        return text;
      }),
  ].join("\n");
}

type Link = { readonly path: string; readonly fragment: string | undefined };

function localLinks(text: string): Link[] {
  return [...text.matchAll(linkPattern)].flatMap(([, target = "", fragment]) =>
    /^[a-z]+:/i.test(target) ? [] : [{ path: target, fragment }],
  );
}

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function ownerRowsBelowHeader(map: string): string[][] {
  return map
    .split("\n")
    .filter((line) => /^\s*\|/.test(line))
    .map(tableCells)
    .filter((cells) => !cells.every((cell) => /^:?-+:?$/.test(cell)))
    .slice(1);
}

function anchorOf(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s/g, "-");
}

function anchorsIn(text: string): Set<string> {
  const anchors = new Set<string>();
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? undefined : /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading?.[1] !== undefined) anchors.add(anchorOf(heading[1]));
  }
  return anchors;
}

function isFile(root: string, path: string): boolean {
  return existsSync(join(root, path)) && statSync(join(root, path)).isFile();
}

function linkProblems(links: readonly Link[], root: string): string[] {
  return links.flatMap(({ path, fragment }) => {
    if (
      glossaryFile.test(path) &&
      nonPlainGlossaryPathProblem(path) !== undefined
    )
      return [];
    if (!existsSync(join(root, path)))
      return [
        `${mapFile} points to ${path}, which does not exist. Repair: correct the link, or remove its row.`,
      ];
    if (fragment === undefined || fragment === "" || !path.endsWith(".md"))
      return [];
    if (!isFile(root, path)) return [];
    const text = readFileSync(join(root, path), "utf8");
    return anchorsIn(text).has(fragment.toLowerCase())
      ? []
      : [
          `${mapFile} points to ${path}#${fragment}, and ${path} has no heading with that anchor. Repair: correct the anchor, or drop it.`,
        ];
  });
}

function nameProblems(owner: string, owners: Set<string>): string[] {
  const key = owner.toLowerCase();
  const seen = owners.has(key);
  owners.add(key);
  if (owner === "")
    return [
      `${mapFile} has a row with no owner name in its first cell. Repair: name the glossary or project that owns those words.`,
    ];
  return seen
    ? [
        `${mapFile} lists the owner "${owner}" in two rows, so its words have two owners. Repair: merge the rows.`,
      ]
    : [];
}

function targetProblems(
  owner: string,
  path: string,
  ownsWords: boolean,
  root: string,
): string[] {
  if (!glossaryFile.test(path))
    return ownsWords
      ? [
          `${mapFile} makes "${owner}" the owner of ${path}, which is not a GLOSSARY.md file. Repair: point the row at the glossary that defines its words, or begin its Owns cell with "No word".`,
        ]
      : [];
  if (nonPlainGlossaryPathProblem(path) !== undefined) return [];
  return isFile(root, path) &&
    !termLine.test(readFileSync(join(root, path), "utf8"))
    ? [
        `${mapFile} makes "${owner}" the owner of ${path}, which defines no term. Repair: point the row at the glossary that defines its words.`,
      ]
    : [];
}

function fileProblems(
  owner: string,
  path: string,
  ownsWords: boolean,
  files: Map<string, string>,
  root: string,
): string[] {
  const held = files.get(path);
  files.set(path, owner);
  const shared =
    held !== undefined && held !== owner
      ? [
          `${mapFile} gives ${path} to both "${held}" and "${owner}". Repair: keep the row of the one that owns it.`,
        ]
      : [];
  return [...shared, ...targetProblems(owner, path, ownsWords, root)];
}

const placeholder = /^[\s\-\u2013\u2014.]*(?:none|n\/a|tbd)?[\s.]*$/i;

function unlinkedProblems(owner: string, where: string, linked: boolean) {
  return !linked && placeholder.test(where)
    ? [
        `${mapFile} makes "${owner}" the owner of words but gives them no place: its Where cell links nothing and names nothing. Repair: link the GLOSSARY.md that defines them, or say where they live.`,
      ]
    : [];
}

function ownerProblems(map: string, root: string): string[] {
  const owners = new Set<string>();
  const files = new Map<string, string>();
  return ownerRowsBelowHeader(map).flatMap(
    ([owner = "", owns = "", ...rest]) => {
      const ownsWords = !/^no word\b/i.test(owns);
      const links = localLinks([owns, ...rest].join(" "));
      return [
        ...nameProblems(owner, owners),
        ...(ownsWords
          ? unlinkedProblems(owner, rest.at(-1) ?? "", links.length > 0)
          : []),
        ...links.flatMap(({ path }) =>
          fileProblems(owner, path, ownsWords, files, root),
        ),
      ];
    },
  );
}

export function glossaryFilesFor(
  optionalTextOf: (path: string) => string | undefined,
): string[] {
  const map = optionalTextOf(mapFile);
  if (map === undefined) return ["GLOSSARY.md"];
  const files = glossaryFilesOf(map);
  return files.length > 0 ? files : ["GLOSSARY.md"];
}

export type GlossaryTexts = readonly {
  readonly path: string;
  readonly text: string;
}[];

function nonPlainGlossaryPathProblem(path: string): string | undefined {
  if (
    !path
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  )
    return undefined;
  return `${mapFile} points to ${path}, which is not a plain repository-relative path. Repair: write the link with no leading / or ./, no trailing /, and no . or .. or empty segment.`;
}

function mappedGlossaryLinks(map: string): string[] {
  const files = new Set<string>();
  for (const { path } of localLinks(map))
    if (glossaryFile.test(path)) files.add(path);
  return [...files];
}

export function glossaryFilesOf(map: string): string[] {
  const files = mappedGlossaryLinks(map);
  const problems = files.flatMap((path) => {
    const problem = nonPlainGlossaryPathProblem(path);
    return problem === undefined ? [] : [problem];
  });
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return files;
}

type Entry = { readonly name: string; readonly body: string };

function entriesOf(text: string): Entry[] {
  const lines = text.split(/\r?\n/);
  return lines.flatMap((line, index) => {
    const name = termHeading.exec(line)?.[1];
    if (name === undefined) return [];
    const body: string[] = [];
    for (const next of lines.slice(index + 1)) {
      if (next.trim() === "" || termHeading.test(next)) break;
      body.push(next);
    }
    return [{ name, body: body.join("\n") }];
  });
}

function isPointer(entry: Entry, from: string, others: readonly string[]) {
  return localLinks(entry.body).some(({ path }) => {
    const resolved = posix.normalize(posix.join(posix.dirname(from), path));
    return others.includes(resolved);
  });
}

type Definition = { readonly path: string; readonly entry: Entry };

function definitionsByName(
  glossaries: GlossaryTexts,
): Map<string, Definition[]> {
  const byName = new Map<string, Definition[]>();
  for (const { path, text } of glossaries) {
    const seen = new Set<string>();
    for (const entry of entriesOf(text)) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      byName.set(entry.name, [
        ...(byName.get(entry.name) ?? []),
        { path, entry },
      ]);
    }
  }
  return byName;
}

export function duplicateTermProblems(glossaries: GlossaryTexts): string[] {
  return [...definitionsByName(glossaries)].flatMap(([name, definitions]) => {
    if (definitions.length < 2) return [];
    const paths = definitions.map(({ path }) => path);
    const owners = definitions.filter(
      ({ path, entry }) =>
        !isPointer(
          entry,
          path,
          paths.filter((other) => other !== path),
        ),
    );
    if (owners.length === 1) return [];
    if (owners.length === 0)
      return [
        `"${name}" is a pointer in every glossary that defines it: ${paths.join(" and ")}. Repair: keep its definition in the one glossary that owns it.`,
      ];
    return [
      `"${name}" is defined in both ${owners[0]?.path} and ${owners[1]?.path}. Repair: keep its definition in the one glossary that owns it, and leave a pointer (a scope sentence and a link to the owner) in the other.`,
    ];
  });
}

function tableRows(map: string): string[] {
  return map.split("\n").filter((line) => /^\s*\|/.test(line));
}

function codePathProblems(map: string): string[] {
  return tableRows(map).flatMap((row) => {
    const withoutLinks = row.replace(/\[[^\]]*\]\([^)]*\)/g, "");
    return [...withoutLinks.matchAll(/`([^`\s]*GLOSSARY\.md)`/g)].map(
      ([, path = ""]) =>
        `${mapFile} writes ${path} as code, so no check reads it as a glossary. Repair: make it a Markdown link.`,
    );
  });
}

function boldTermProblems(map: string, glossaries: GlossaryTexts): string[] {
  const defined = new Set(
    glossaries.flatMap(({ text }) => entriesOf(text).map(({ name }) => name)),
  );
  return ownerRowsBelowHeader(map).flatMap((cells) => {
    const [owner = "", ...rest] = cells;
    if (!localLinks(rest.join(" ")).some(({ path }) => glossaryFile.test(path)))
      return [];
    return [...rest.join(" ").matchAll(/\*\*([^*]+)\*\*/g)].flatMap(
      ([, term = ""]) =>
        defined.has(term)
          ? []
          : [
              `${mapFile} bolds "${term}" in the row of "${owner}", and no glossary defines it. Repair: add its entry, or unbold it.`,
            ],
    );
  });
}

function unlinkedGlossaryProblems(
  map: string,
  tracked: readonly string[],
): string[] {
  const linked = new Set(mappedGlossaryLinks(map));
  return tracked.flatMap((path) =>
    glossaryFile.test(path) &&
    !path.startsWith(shippedFolder) &&
    !path.startsWith("node_modules/") &&
    !linked.has(path)
      ? [
          `${path} is a glossary that ${mapFile} does not link. Repair: add a row to ${mapFile} that links ${path} and names the folder it governs.`,
        ]
      : [],
  );
}

export function glossaryContractProblems(
  map: string,
  glossaries: GlossaryTexts,
  tracked?: readonly string[],
): string[] {
  const nonPlain = mappedGlossaryLinks(map).flatMap((path) => {
    const problem = nonPlainGlossaryPathProblem(path);
    return problem === undefined ? [] : [problem];
  });
  if (nonPlain.length > 0) return nonPlain;
  return [
    ...codePathProblems(map),
    ...(tracked === undefined ? [] : unlinkedGlossaryProblems(map, tracked)),
    ...duplicateTermProblems(glossaries),
    ...boldTermProblems(map, glossaries),
  ];
}

function linkedGlossaries(map: string, root: string): GlossaryTexts {
  return mappedGlossaryLinks(map).flatMap((path) =>
    nonPlainGlossaryPathProblem(path) === undefined && isFile(root, path)
      ? [{ path, text: readFileSync(join(root, path), "utf8") }]
      : [],
  );
}

export function mapProblems(
  map: string,
  root: string,
  tracked?: readonly string[],
): string[] {
  const links = localLinks(map);
  if (links.length === 0)
    return [
      `${mapFile} points to no glossary file, so this check would check nothing. Repair: link each glossary it names.`,
    ];
  const ownGlossary = links.some(({ path }) => path === "GLOSSARY.md");
  return [
    ...(ownGlossary
      ? []
      : [
          `${mapFile} does not link this repository's own GLOSSARY.md, so it names no glossary that this check can read. Repair: link GLOSSARY.md in the row of the glossary that owns this repository's words.`,
        ]),
    ...linkProblems(links, root),
    ...ownerProblems(map, root),
    ...glossaryContractProblems(map, linkedGlossaries(map, root), tracked),
  ];
}
