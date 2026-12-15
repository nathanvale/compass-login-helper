import { gitNames } from "./glossary.ts";
import { stagedEnvironment } from "./git-environment.ts";

type BlobEntry = { readonly object: string; readonly path: string };

function runGit(
  root: string,
  args: readonly string[],
  description: string,
  stdin?: Uint8Array,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Buffer {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: stagedEnvironment(root, env),
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout || result.exitCode !== 0)
    throw new Error(
      `names check: git ${args.join(" ")} could not read ${description}. Repair: resolve git's failure and run the check again. ${result.stderr.toString().trim()}`,
    );
  return result.stdout;
}

function readBlobs(
  root: string,
  entries: readonly BlobEntry[],
  description: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Map<string, string> {
  const texts = new Map<string, string>();
  if (entries.length === 0) return texts;
  const output = runGit(
    root,
    ["cat-file", "--batch"],
    description,
    new TextEncoder().encode(
      `${entries.map(({ object }) => object).join("\n")}\n`,
    ),
    env,
  );
  let offset = 0;
  for (const { object, path } of entries) {
    const end = output.indexOf(10, offset);
    const header = output.subarray(offset, end).toString();
    const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    const size = Number(match?.[2]);
    if (
      match?.[1] !== object ||
      !Number.isSafeInteger(size) ||
      end < offset ||
      end + size + 1 >= output.length
    )
      throw new Error(
        `names check: git returned an incomplete blob for ${description}. Repair: restore the git objects and run the check again.`,
      );
    offset = end + 1;
    texts.set(path, output.subarray(offset, offset + size).toString());
    offset += size + 1;
  }
  return texts;
}

export function stagedTexts(
  root: string,
  include: (path: string) => boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Map<string, string> {
  const description = "the staged public surface";
  const entries = gitNames(
    runGit(root, ["ls-files", "--stage", "-z"], description, undefined, env),
    description,
  )
    .split("\0")
    .filter(
      (entry) => entry !== "" && include(entry.slice(entry.indexOf("\t") + 1)),
    )
    .map((entry) => {
      const match = /^(100644|100755) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(entry);
      if (match === null)
        throw new Error(
          "names check: the staged public surface has a non-file or unresolved index entry. Repair: resolve the index and stage regular source files.",
        );
      return { object: match[2] ?? "", path: match[3] ?? "" };
    });
  return readBlobs(root, entries, description, env);
}

export function treeTexts(
  root: string,
  revision: string,
  include: (path: string) => boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Map<string, string> {
  const description = `the public surface at ${revision}`;
  const entries = gitNames(
    runGit(
      root,
      ["ls-tree", "-r", "-z", revision],
      description,
      undefined,
      env,
    ),
    description,
  )
    .split("\0")
    .flatMap((entry) => {
      if (entry === "") return [];
      const tab = entry.indexOf("\t");
      if (tab < 0) return [];
      const path = entry.slice(tab + 1);
      if (!include(path)) return [];
      const match = /^(100644|100755) blob ([0-9a-f]+)$/.exec(
        entry.slice(0, tab),
      );
      return match === null ? [] : [{ object: match[2] ?? "", path }];
    });
  return readBlobs(root, entries, description, env);
}
