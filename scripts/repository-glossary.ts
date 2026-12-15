import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  duplicateTermProblems,
  glossaryContractProblems,
  glossaryFilesFor,
  mapFile,
} from "./glossary-map.ts";
import {
  type Glossary,
  gitInNamesCheck,
  readGlossary,
  readOptionalUtf8,
  stagedText,
  trackedFiles,
} from "./glossary.ts";

function optionalStagedText(root: string, path: string): string | undefined {
  const listed = gitInNamesCheck(root, [
    "ls-files",
    "--stage",
    "-z",
    "--",
    path,
  ]);
  if (listed.exitCode !== 0)
    throw new Error(`git ls-files failed: ${listed.stderr.toString().trim()}`);
  return listed.stdout.toString() === "" ? undefined : stagedText(root, path);
}

function joinGlossaries(glossaries: readonly Glossary[]): Glossary {
  const qualifyTerms = new Map<string, readonly string[]>();
  for (const glossary of glossaries)
    for (const [word, names] of glossary.qualifyTerms)
      qualifyTerms.set(word, [
        ...new Set([...(qualifyTerms.get(word) ?? []), ...names]),
      ]);
  return {
    terms: glossaries.flatMap((glossary) => glossary.terms),
    qualify: glossaries.flatMap((glossary) => glossary.qualify),
    qualifyTerms,
  };
}

function readMappedGlossary(
  textOf: (path: string) => string,
  optionalTextOf: (path: string) => string | undefined,
  tracked: () => readonly string[] | undefined,
): Glossary {
  const map = optionalTextOf(mapFile);
  const loaded = glossaryFilesFor(optionalTextOf).map((path) => ({
    path,
    text: textOf(path),
  }));
  const problems =
    map === undefined
      ? duplicateTermProblems(loaded)
      : glossaryContractProblems(map, loaded, tracked());
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return joinGlossaries(
    loaded.map(({ path, text }) => readGlossary(text, path)),
  );
}

export function readGlossaryFrom(
  optionalTextOf: (path: string) => string | undefined,
  tracked: () => readonly string[] | undefined = () => undefined,
): Glossary {
  return readMappedGlossary(
    (path) => {
      const text = optionalTextOf(path);
      if (text === undefined)
        throw new Error(
          `${mapFile} points to ${path}, which does not exist. Repair: correct the link, or remove its row.`,
        );
      return text;
    },
    optionalTextOf,
    tracked,
  );
}

export function readRepositoryGlossary(root: string): Glossary {
  return readGlossaryFrom(
    (path) => readOptionalUtf8(join(root, path)),
    () => (existsSync(join(root, ".git")) ? trackedFiles(root) : undefined),
  );
}

export function readStagedGlossary(root: string): Glossary {
  return readMappedGlossary(
    (path) => stagedText(root, path),
    (path) => optionalStagedText(root, path),
    () => trackedFiles(root, true),
  );
}
