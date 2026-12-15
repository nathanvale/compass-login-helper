import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { testFolder } from "./support/test-folder.ts";

const passwordEnvVar = "COMPASS_LOGIN_PASSWORD";

const repoRoot = resolve(import.meta.dir, "..");
const cli = join(repoRoot, "src/cli.ts");

test("unknown CLI flags withhold stdout, emit usage JSON to stderr, and exit 2", () => {
  const elsewhere = testFolder("cli-usage-");
  try {
    const child = Bun.spawnSync(
      [process.execPath, "--no-env-file", "run", cli, "--unknown-flag"],
      { cwd: elsewhere, stdout: "pipe", stderr: "pipe" },
    );
    const stdout = child.stdout.toString();
    const stderr = child.stderr.toString();
    expect({ exitCode: child.exitCode, stdout }).toEqual({
      exitCode: 2,
      stdout: "",
    });
    expect(JSON.parse(stderr.trim())).toMatchObject({
      outcome: "usage",
      code: null,
    });
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("importing src/cli.ts with --login prints nothing and exits 0", () => {
  const elsewhere = testFolder("cli-import-");
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--eval",
        `process.argv = [process.execPath, ${JSON.stringify(cli)}, "--login"]; await import(${JSON.stringify(cli)});`,
      ],
      { cwd: elsewhere, stdout: "pipe", stderr: "pipe" },
    );
    expect({
      exitCode: child.exitCode,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    }).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("poisoned cwd .env is never loaded when running with --no-env-file and bunfig env = false", () => {
  const elsewhere = testFolder("cli-dotenv-");
  try {
    writeFileSync(
      join(elsewhere, ".env"),
      `${passwordEnvVar}=poisoned_secret_from_dotenv\n`,
    );
    const bunfigText = readFileSync(join(repoRoot, "bunfig.toml"), "utf8");
    const pkgText = readFileSync(join(repoRoot, "package.json"), "utf8");
    expect(bunfigText).toContain("env = false");
    expect(pkgText).toContain("--no-env-file");

    const envWithoutSecret = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== passwordEnvVar),
    );
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--eval",
        `console.log(JSON.stringify({ value: process.env[${JSON.stringify(passwordEnvVar)}] ?? null }))`,
      ],
      {
        cwd: elsewhere,
        env: envWithoutSecret,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect({
      exitCode: child.exitCode,
      stderr: child.stderr.toString(),
    }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(child.stdout.toString())).toEqual({ value: null });
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
