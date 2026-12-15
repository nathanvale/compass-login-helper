import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SeamAction = "GET" | "PATCH" | "POST" | "PUT" | "DELETE";

export type SeamResult = {
  readonly status: number;
  readonly body: unknown;
  readonly message?: string;
};

export type SettingsSeam = {
  readonly request: (
    method: SeamAction,
    endpoint: string,
    payload?: unknown,
  ) => Promise<SeamResult>;
};

export type RepositoryTarget = {
  readonly repositoryOwner: string;
  readonly name: string;
};

const ghTimeoutMilliseconds = 15_000;
const gitTimeoutMilliseconds = 4_000;
const gitLocationVariables: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
  "GIT_QUARANTINE_PATH",
];

function gitEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !gitLocationVariables.includes(name),
    ),
  );
  return {
    ...cleaned,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
}

function runGitOriginUrl(
  root: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): RepositoryTarget | undefined {
  const remote = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: gitEnvironment(env),
    stdout: "pipe",
    stderr: "pipe",
    timeout: gitTimeoutMilliseconds,
  });
  if (remote.exitCode !== 0) return undefined;
  return parseRemoteTarget(remote.stdout.toString());
}

export function originRepositoryTarget(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): RepositoryTarget | undefined {
  return runGitOriginUrl(root, ["remote", "get-url", "--push", "origin"], env);
}

function parseRemoteTarget(url: string): RepositoryTarget | undefined {
  const trimmed = url.trim().replace(/\.git$/, "");
  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)$/i.exec(
    trimmed,
  );
  if (httpsMatch?.[1] !== undefined && httpsMatch[2] !== undefined)
    return { repositoryOwner: httpsMatch[1], name: httpsMatch[2] };
  const sshMatch =
    /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+)$/i.exec(trimmed);
  if (sshMatch?.[1] !== undefined && sshMatch[2] !== undefined)
    return { repositoryOwner: sshMatch[1], name: sshMatch[2] };
  return undefined;
}

function parseRepositorySlug(value: string): RepositoryTarget | undefined {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value.trim());
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { repositoryOwner: match[1], name: match[2] };
}

export function resolveRepositoryTarget(
  root: string,
  explicitRepo?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): RepositoryTarget | undefined {
  if (explicitRepo !== undefined) return parseRepositorySlug(explicitRepo);
  const pushTarget = originRepositoryTarget(root, env);
  if (pushTarget !== undefined) return pushTarget;
  const fetchTarget = runGitOriginUrl(
    root,
    ["remote", "get-url", "origin"],
    env,
  );
  if (fetchTarget !== undefined) return fetchTarget;
  const repositoryJson = join(root, "repository.json");
  if (!existsSync(repositoryJson)) return undefined;
  try {
    const data: unknown = JSON.parse(readFileSync(repositoryJson, "utf8"));
    const web: unknown =
      typeof data === "object" && data !== null
        ? Reflect.get(data, "web")
        : undefined;
    return typeof web === "string" ? parseRemoteTarget(web) : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonBody(
  text: string,
):
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly raw: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, body: null };
  try {
    return { ok: true, body: JSON.parse(trimmed) };
  } catch {
    return { ok: false, raw: trimmed };
  }
}

function extractHttpStatus(stderr: string, body: unknown): number {
  const bodyStatus: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "status")
      : undefined;
  if (typeof bodyStatus === "string" && /^\d{3}$/.test(bodyStatus))
    return Number(bodyStatus);
  if (typeof bodyStatus === "number") return bodyStatus;
  const match = /HTTP (\d{3})/.exec(stderr);
  return match?.[1] !== undefined ? Number(match[1]) : 0;
}

function extractMessage(stderr: string, body: unknown): string {
  const bodyMessage: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "message")
      : undefined;
  if (typeof bodyMessage === "string" && bodyMessage.trim() !== "")
    return bodyMessage.trim();
  return stderr.trim();
}

function commandSeamArguments(
  method: SeamAction,
  endpoint: string,
  hasPayload: boolean,
  executable = "gh",
): readonly string[] {
  const args = [
    executable,
    "api",
    "--hostname",
    "github.com",
    "--method",
    method,
    "-H",
    "Accept: application/vnd.github+json",
    "-H",
    "X-GitHub-Api-Version: 2022-11-28",
    endpoint,
  ];
  if (hasPayload) args.push("--input", "-");
  return args;
}

function startErrorMessage(
  method: SeamAction,
  endpoint: string,
  error: unknown,
): string {
  const detail = error instanceof Error ? error.message : String(error);
  const code: unknown =
    typeof error === "object" && error !== null
      ? Reflect.get(error, "code")
      : undefined;
  return code === "ENOENT"
    ? `gh executable not found on PATH (${detail})`
    : `gh api ${method} ${endpoint} failed to start: ${detail}`;
}

export function commandSeam(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  executable = "gh",
): SettingsSeam {
  return {
    request: async (method, endpoint, payload) => {
      const args = [
        ...commandSeamArguments(
          method,
          endpoint,
          payload !== undefined,
          executable,
        ),
      ];
      let result: Bun.SyncSubprocess<"pipe", "pipe">;
      try {
        result = Bun.spawnSync(args, {
          cwd,
          env,
          stdin:
            payload === undefined
              ? "ignore"
              : new TextEncoder().encode(JSON.stringify(payload)),
          stdout: "pipe",
          stderr: "pipe",
          timeout: ghTimeoutMilliseconds,
        });
      } catch (error) {
        await Promise.resolve();
        return {
          status: 0,
          body: null,
          message: startErrorMessage(method, endpoint, error),
        };
      }
      await Promise.resolve();
      if (result.exitedDueToTimeout)
        return {
          status: 0,
          body: null,
          message: `gh api ${method} ${endpoint} timed out after ${String(ghTimeoutMilliseconds)} ms`,
        };
      const stdout = result.stdout.toString();
      const stderr = result.stderr.toString();
      const parsed = parseJsonBody(stdout);
      if (result.exitCode === 0) {
        if (!parsed.ok)
          return {
            status: 0,
            body: null,
            message: `gh api ${method} ${endpoint} returned invalid JSON`,
          };
        return { status: 200, body: parsed.body };
      }
      const body = parsed.ok ? parsed.body : parsed.raw;
      return {
        status: extractHttpStatus(stderr, body),
        body,
        message: extractMessage(stderr, body),
      };
    },
  };
}
