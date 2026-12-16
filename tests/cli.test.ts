import { expect, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { readRuleEntry } from "../src/rules.ts";
import { testFolder } from "./support/test-folder.ts";

const passwordEnvVar = "COMPASS_LOGIN_PASSWORD";
const configEnvVar = "COMPASS_LOGIN_CONFIG";

const repoRoot = resolve(import.meta.dir, "..");
const cli = join(repoRoot, "src/cli.ts");
const wrapperPath = join(repoRoot, "scripts/login-helper");
const expectedConfigDir = join(
  "/",
  "usr",
  "local",
  "etc",
  "nathanvale.com",
  "compass",
);
const legacyConfigDir = join("/", "usr", "local", "etc", "compass");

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

test("real helper CLI targets namespaced Root login config, ignores poisoned cwd .env, and ships executable --no-env-file wrapper", () => {
  const elsewhere = testFolder("cli-dotenv-");
  try {
    const evilConfigPath = join(elsewhere, "evil.json");
    writeFileSync(
      evilConfigPath,
      JSON.stringify({ portalOrigin: "https://evil.invalid" }),
    );
    writeFileSync(
      join(elsewhere, ".env"),
      `${passwordEnvVar}=poisoned-secret\n${configEnvVar}=${evilConfigPath}\n`,
    );
    const bunfigText = readFileSync(join(repoRoot, "bunfig.toml"), "utf8");
    const pkg: unknown = JSON.parse(
      readFileSync(join(repoRoot, "package.json"), "utf8"),
    );
    const scripts = readRuleEntry(pkg, "scripts");
    expect(bunfigText).toContain("env = false");
    expect(String(readRuleEntry(scripts, "start"))).toContain("--no-env-file");
    expect(String(readRuleEntry(scripts, "build:helper"))).toContain(
      "bun build src/cli.ts",
    );

    const wrapperStats = statSync(wrapperPath);
    expect(wrapperStats.mode & 0o777).toBe(0o755);
    expect(readFileSync(wrapperPath, "utf8")).toContain("--no-env-file");

    const envWithoutPoison = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key !== passwordEnvVar && key !== configEnvVar,
      ),
    );
    const child = Bun.spawnSync(
      [process.execPath, "--no-env-file", cli, "--login"],
      {
        cwd: elsewhere,
        env: envWithoutPoison,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stdout = child.stdout.toString();
    const stderr = child.stderr.toString();
    expect({ exitCode: child.exitCode, stdout }).toEqual({
      exitCode: 3,
      stdout: "",
    });
    expect(stderr).not.toContain("poisoned-secret");
    expect(stderr).not.toContain(evilConfigPath);
    expect(stderr).not.toContain(legacyConfigDir);
    const parsedStderr: unknown = JSON.parse(stderr.trim());
    expect(parsedStderr).toMatchObject({
      outcome: "config-refused",
      code: null,
    });
    if (!existsSync(expectedConfigDir)) {
      expect(String(readRuleEntry(parsedStderr, "repair"))).toContain(
        expectedConfigDir,
      );
    }
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
