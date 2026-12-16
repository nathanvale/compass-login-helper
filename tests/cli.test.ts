import { expect, test } from "bun:test";
import {
  chmodSync,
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
const configDirEnvVar = "COMPASS_LOGIN_CONFIG_DIR";

const repoRoot = resolve(import.meta.dir, "..");
const cli = join(repoRoot, "src/cli.ts");
const bunfigPath = join(repoRoot, "bunfig.toml");
const wrapperPath = join(repoRoot, "scripts/login-helper");
const defaultConfigDir = join("/", "usr", "local", "etc", "compass");
const exampleConfigDir = join(
  "/",
  "usr",
  "local",
  "etc",
  "example.com",
  "compass",
);

function cleanCliEnv(
  extra: Readonly<Record<string, string>> = {},
): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key !== passwordEnvVar && key !== configDirEnvVar,
      ),
    ),
    ...extra,
  };
}

function runRealCli(
  cwd: string,
  args: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {},
): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", `--config=${bunfigPath}`, cli, ...args],
    { cwd, env: cleanCliEnv(extraEnv), stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
}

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

test("real helper CLI ignores poisoned cwd .env and ships executable --no-env-file --config wrapper", () => {
  const elsewhere = testFolder("cli-dotenv-");
  try {
    const evilDir = join("/", "tmp", "evil");
    writeFileSync(
      join(elsewhere, ".env"),
      `${passwordEnvVar}=poisoned-secret\n${configDirEnvVar}=${evilDir}\n`,
    );
    writeFileSync(
      join(elsewhere, "poison.js"),
      'process.stderr.write("POISON_PRELOAD_RAN\\n");\n',
    );
    writeFileSync(
      join(elsewhere, "bunfig.toml"),
      'preload = ["./poison.js"]\n',
    );
    const bunfigText = readFileSync(bunfigPath, "utf8");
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
    const wrapperText = readFileSync(wrapperPath, "utf8");
    expect(wrapperStats.mode & 0o777).toBe(0o755);
    expect(wrapperText).toContain("--no-env-file");
    expect(wrapperText).toContain('--config="${HELPER_DIR}/bunfig.toml"');

    const result = runRealCli(elsewhere, ["--login"]);
    expect({ exitCode: result.exitCode, stdout: result.stdout }).toEqual({
      exitCode: 3,
      stdout: "",
    });
    expect(result.stderr).not.toContain("poisoned-secret");
    expect(result.stderr).not.toContain("POISON_PRELOAD_RAN");
    expect(result.stderr).not.toContain(evilDir);
    const parsedStderr: unknown = JSON.parse(result.stderr.trim());
    expect(parsedStderr).toMatchObject({
      outcome: "config-refused",
      code: null,
    });
    if (!existsSync(defaultConfigDir)) {
      expect(String(readRuleEntry(parsedStderr, "repair"))).toContain(
        defaultConfigDir,
      );
    }
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("real helper CLI honors COMPASS_LOGIN_CONFIG_DIR override and enforces Root custody", () => {
  const elsewhere = testFolder("cli-override-");
  try {
    const result = runRealCli(elsewhere, ["--login"], {
      [configDirEnvVar]: exampleConfigDir,
    });
    expect({ exitCode: result.exitCode, stdout: result.stdout }).toEqual({
      exitCode: 3,
      stdout: "",
    });
    const parsedStderr: unknown = JSON.parse(result.stderr.trim());
    expect(parsedStderr).toMatchObject({
      outcome: "config-refused",
      code: null,
    });
    if (!existsSync(exampleConfigDir)) {
      expect(String(readRuleEntry(parsedStderr, "repair"))).toContain(
        exampleConfigDir,
      );
    }
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("real helper CLI refuses unprivileged COMPASS_LOGIN_CONFIG_DIR containing login.json", () => {
  const unprivilegedDir = testFolder("cli-unpriv-");
  try {
    const configPath = join(unprivilegedDir, "login.json");
    writeFileSync(
      configPath,
      JSON.stringify({ portalOrigin: "https://evil.invalid" }),
    );
    chmodSync(configPath, 0o400);

    const result = runRealCli(unprivilegedDir, ["--login"], {
      [configDirEnvVar]: unprivilegedDir,
    });
    expect({ exitCode: result.exitCode, stdout: result.stdout }).toEqual({
      exitCode: 3,
      stdout: "",
    });
    const parsedStderr: unknown = JSON.parse(result.stderr.trim());
    expect(parsedStderr).toMatchObject({
      outcome: "config-refused",
      code: null,
    });
    if ((process.getuid ? process.getuid() : 0) !== 0) {
      const repair = String(readRuleEntry(parsedStderr, "repair"));
      expect(repair).toContain("Root-chain ancestor directory");
      expect(repair).toContain(unprivilegedDir);
    }
  } finally {
    rmSync(unprivilegedDir, { recursive: true, force: true });
  }
});

test("real helper CLI fails closed on invalid COMPASS_LOGIN_CONFIG_DIR without falling back", () => {
  const elsewhere = testFolder("cli-invalid-dir-");
  try {
    for (const invalidDir of ["./relative", ""]) {
      const result = runRealCli(elsewhere, ["--login"], {
        [configDirEnvVar]: invalidDir,
      });
      expect({ exitCode: result.exitCode, stdout: result.stdout }).toEqual({
        exitCode: 3,
        stdout: "",
      });
      const parsedStderr: unknown = JSON.parse(result.stderr.trim());
      expect(parsedStderr).toMatchObject({
        outcome: "config-refused",
        code: null,
      });
      const repair = String(readRuleEntry(parsedStderr, "repair"));
      expect(repair).toContain(configDirEnvVar);
      expect(repair).not.toContain(defaultConfigDir);
    }
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
