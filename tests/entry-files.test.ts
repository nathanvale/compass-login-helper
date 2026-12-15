import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git, gitFixture } from "./support/git-fixture.ts";

const root = resolve(import.meta.dir, "..");
const runMilliseconds = 20_000;
const repositoryLocation: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
];

const created: string[] = [];
afterAll(() => {
  for (const folder of created)
    rmSync(folder, { recursive: true, force: true });
});

function commitFiles(
  fixture: string,
  message: string,
  files: Record<string, string>,
): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(fixture, path)), { recursive: true });
    writeFileSync(join(fixture, path), content);
  }
  git(fixture, "add", "--", ...Object.keys(files));
  git(fixture, "commit", "--quiet", "--no-verify", "-m", message);
  return git(fixture, "rev-parse", "HEAD");
}

function refusingFixture(): string {
  const fixture = gitFixture("entry-files-");
  created.push(fixture);
  const base = commitFiles(fixture, "chore: start the fixture", {
    "package.json": `${JSON.stringify({ name: "entry-files-fixture", private: true })}\n`,
    ".changeset/README.md": "# Changesets\n",
    "src/value.ts": "export const value = 1;\n",
  });
  git(fixture, "update-ref", "refs/remotes/origin/main", base);
  commitFiles(fixture, "test: change a gated path with no changeset", {
    "src/value.ts": "export const value = 2;\n",
  });
  return fixture;
}

function run(fixture: string, args: readonly string[]) {
  const child = Bun.spawnSync([process.execPath, ...args], {
    cwd: fixture,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !repositoryLocation.includes(name),
        ),
      ),
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: runMilliseconds,
    killSignal: "SIGKILL",
  });
  return {
    exitCode: child.exitCode,
    output: `${child.stdout.toString()}${child.stderr.toString()}`,
  };
}

const entryFiles = [
  [
    "scripts/check-commit-labels.ts",
    join(root, "scripts/check-commit-labels.ts"),
    "is labelled `test` but changes non-test paths",
  ],
  [
    "scripts/check-gated-paths.ts",
    join(root, "scripts/check-gated-paths.ts"),
    "adds no changeset",
  ],
] as const;

describe("an entry file runs its command only when run, never when imported", () => {
  test.each(entryFiles)(
    "importing %s prints nothing and exits 0, where running it prints its refusal",
    (_name, file, refusal) => {
      const fixture = refusingFixture();
      const ran = run(fixture, [file]);
      const imported = run(fixture, [
        "--eval",
        `await import(${JSON.stringify(file)});`,
      ]);
      expect({
        ranPrintsRefusal: ran.output.includes(refusal),
        imported,
      }).toEqual({
        ranPrintsRefusal: true,
        imported: { exitCode: 0, output: "" },
      });
    },
    runMilliseconds * 3,
  );
});
