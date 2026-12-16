import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { processGroupEnvironment, runProcessGroup } from "./process-group.ts";
import type { RuleCheck } from "./rules.ts";
import {
  LoginPath,
  PortalOrigin,
  TimeoutMilliseconds,
  readRuleEntry,
  ruleRefusal,
  ruleValue,
} from "./rules.ts";

const maxConfigBytes = 65_536;
const exactConfigMode = 0o400;
const writableBits = 0o222;
const groupOrOtherWritableBits = 0o022;
const ownerExecuteBit = 0o100;
const controlCharacterPattern = /\p{Cc}/u;
const aclLinePattern = /^\s*\d+:\s+(\S+)\s+(allow|deny)\s+(.+)$/;
const loginConfigDirEnvVar = "COMPASS_LOGIN_CONFIG_DIR";

type AclEntry = {
  readonly principal: string;
  readonly action: "allow" | "deny";
  readonly permissions: readonly string[];
};

export type ReadAcl = (
  filePath: string,
  signal: AbortSignal,
) => Promise<RuleCheck<readonly AclEntry[]>>;

export type LoginSelectors = {
  readonly usernameInput: string;
  readonly passwordInput: string;
  readonly submitButton: string;
  readonly alternateSignInButton?: string;
  readonly postLoginMarker: string;
  readonly mfaMarker: string;
  readonly captchaMarker: string;
  readonly errorMarker: string;
};

export type RootLoginConfig = {
  readonly portalOrigin: PortalOrigin;
  readonly loginPath: LoginPath;
  readonly username: string;
  readonly chromiumExecutablePath: string;
  readonly lockFilePath: string;
  readonly circuitBreakerPath: string;
  readonly timeoutMilliseconds: TimeoutMilliseconds;
  readonly selectors: LoginSelectors;
};

type AncestorStats = {
  readonly isDirectory: () => boolean;
  readonly uid: number;
  readonly mode: number;
};

type RootConfigRequest = {
  readonly configPath: string;
  readonly expectedUid: number;
  readonly expectedAclPrincipal?: string;
  readonly rootChainBoundary?: string;
  readonly readAcl?: ReadAcl;
  readonly lsExecutable?: string;
  readonly statAncestor?: (path: string) => Promise<AncestorStats>;
  readonly signal: AbortSignal;
};

type CustodyOptions = {
  readonly rootChainBoundary?: string;
};

function parseNonEmptyString(raw: unknown, label: string): RuleCheck<string> {
  if (typeof raw !== "string")
    return ruleRefusal(`${label} must be a non-empty string.`);
  const trimmed = raw.trim();
  if (trimmed.length === 0 || controlCharacterPattern.test(raw))
    return ruleRefusal(
      `${label} must be a non-empty string without control characters.`,
    );
  return ruleValue(trimmed);
}

function isCanonicalAbsolutePath(filePath: string): boolean {
  if (!isAbsolute(filePath) || filePath.includes("\0")) return false;
  if (resolve(filePath) !== filePath) return false;
  const segments = filePath.split("/");
  return !segments.includes(".") && !segments.includes("..");
}

export function readRootLoginConfigPath(
  environment: Readonly<Record<string, string | undefined>>,
): RuleCheck<string> {
  const rawDir = new Map(Object.entries(environment)).get(loginConfigDirEnvVar);
  if (rawDir === undefined) {
    return ruleValue(join("/", "usr", "local", "etc", "compass", "login.json"));
  }
  if (
    rawDir.length === 0 ||
    rawDir.trim() !== rawDir ||
    controlCharacterPattern.test(rawDir) ||
    !rawDir.isWellFormed() ||
    rawDir === "/" ||
    !isCanonicalAbsolutePath(rawDir)
  ) {
    return ruleRefusal(
      `${loginConfigDirEnvVar} must be a canonical absolute directory path.`,
    );
  }
  return ruleValue(join(rawDir, "login.json"));
}

function parseAbsolutePath(raw: unknown, label: string): RuleCheck<string> {
  const checked = parseNonEmptyString(raw, label);
  if (!checked.ok) return checked;
  if (!isCanonicalAbsolutePath(checked.value))
    return ruleRefusal(`${label} must be a canonical absolute path.`);
  return checked;
}

function parseSelectorField(
  raw: object,
  key: keyof LoginSelectors,
): RuleCheck<string> {
  return parseNonEmptyString(readRuleEntry(raw, key), `selectors.${key}`);
}

function parseOptionalSelector(
  raw: object,
  key: "alternateSignInButton",
): RuleCheck<string | undefined> {
  const value = readRuleEntry(raw, key);
  if (value === undefined) return ruleValue(undefined);
  const parsed = parseNonEmptyString(value, `selectors.${key}`);
  return parsed.ok
    ? parsed
    : ruleRefusal(
        `${parsed.reason} Repair: provide a valid CSS selector string or omit selectors.${key} to disable the alternate sign-in chooser.`,
      );
}

function parseSelectors(raw: unknown): RuleCheck<LoginSelectors> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return ruleRefusal("Root login config selectors must be a JSON object.");
  const usernameInput = parseSelectorField(raw, "usernameInput");
  if (!usernameInput.ok) return usernameInput;
  const passwordInput = parseSelectorField(raw, "passwordInput");
  if (!passwordInput.ok) return passwordInput;
  const submitButton = parseSelectorField(raw, "submitButton");
  if (!submitButton.ok) return submitButton;
  const alternateSignInButton = parseOptionalSelector(
    raw,
    "alternateSignInButton",
  );
  if (!alternateSignInButton.ok) return alternateSignInButton;
  const postLoginMarker = parseSelectorField(raw, "postLoginMarker");
  if (!postLoginMarker.ok) return postLoginMarker;
  const mfaMarker = parseSelectorField(raw, "mfaMarker");
  if (!mfaMarker.ok) return mfaMarker;
  const captchaMarker = parseSelectorField(raw, "captchaMarker");
  if (!captchaMarker.ok) return captchaMarker;
  const errorMarker = parseSelectorField(raw, "errorMarker");
  if (!errorMarker.ok) return errorMarker;
  return ruleValue({
    usernameInput: usernameInput.value,
    passwordInput: passwordInput.value,
    submitButton: submitButton.value,
    ...(alternateSignInButton.value === undefined
      ? {}
      : { alternateSignInButton: alternateSignInButton.value }),
    postLoginMarker: postLoginMarker.value,
    mfaMarker: mfaMarker.value,
    captchaMarker: captchaMarker.value,
    errorMarker: errorMarker.value,
  });
}

function parsePathField(raw: object, key: string): RuleCheck<string> {
  return parseAbsolutePath(readRuleEntry(raw, key), key);
}

function parseRootLoginConfigPayload(raw: unknown): RuleCheck<RootLoginConfig> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return ruleRefusal("Root login config must be a JSON object.");
  const portalOrigin = PortalOrigin.parse(readRuleEntry(raw, "portalOrigin"));
  if (!portalOrigin.ok) return portalOrigin;
  const loginPath = LoginPath.parse(readRuleEntry(raw, "loginPath"));
  if (!loginPath.ok) return loginPath;
  const username = parseNonEmptyString(
    readRuleEntry(raw, "username"),
    "username",
  );
  if (!username.ok) return username;
  const chromiumExecutablePath = parsePathField(raw, "chromiumExecutablePath");
  if (!chromiumExecutablePath.ok) return chromiumExecutablePath;
  const lockFilePath = parsePathField(raw, "lockFilePath");
  if (!lockFilePath.ok) return lockFilePath;
  const circuitBreakerPath = parsePathField(raw, "circuitBreakerPath");
  if (!circuitBreakerPath.ok) return circuitBreakerPath;
  const timeoutMilliseconds = TimeoutMilliseconds.parse(
    readRuleEntry(raw, "timeoutMilliseconds"),
  );
  if (!timeoutMilliseconds.ok) return timeoutMilliseconds;
  const selectors = parseSelectors(readRuleEntry(raw, "selectors"));
  if (!selectors.ok) return selectors;
  return ruleValue({
    portalOrigin: portalOrigin.value,
    loginPath: loginPath.value,
    username: username.value,
    chromiumExecutablePath: chromiumExecutablePath.value,
    lockFilePath: lockFilePath.value,
    circuitBreakerPath: circuitBreakerPath.value,
    timeoutMilliseconds: timeoutMilliseconds.value,
    selectors: selectors.value,
  });
}

function ancestorChain(targetPath: string, boundary?: string): string[] {
  const stop = boundary === undefined ? "/" : resolve(boundary);
  const dirs: string[] = [];
  let current = dirname(resolve(targetPath));
  for (;;) {
    dirs.push(current);
    if (current === stop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

async function verifyRootChain(
  targetPath: string,
  expectedUid: number,
  boundary?: string,
  statAncestor: (path: string) => Promise<AncestorStats> = lstat,
): Promise<RuleCheck<true>> {
  const ancestors = ancestorChain(targetPath, boundary);
  for (const dir of ancestors) {
    let stats: AncestorStats;
    try {
      stats = await statAncestor(dir);
    } catch {
      return ruleRefusal(
        `Root-chain ancestor directory could not be inspected: ${dir}.`,
      );
    }
    if (!stats.isDirectory())
      return ruleRefusal(`Root-chain ancestor is not a directory: ${dir}.`);
    if (stats.uid !== expectedUid)
      return ruleRefusal(
        `Root-chain ancestor directory is not owned by expected UID: ${dir}.`,
      );
    if ((stats.mode & groupOrOtherWritableBits) !== 0)
      return ruleRefusal(
        `Root-chain ancestor directory is group- or world-writable: ${dir}.`,
      );
  }
  return ruleValue(true);
}

const aclPermissionTokenPattern = /^[a-z_]+$/;

function parseMacOsAclLine(line: string): RuleCheck<AclEntry> {
  const match = aclLinePattern.exec(line);
  if (match === null || line.includes("inherited")) {
    return ruleRefusal(
      "Unrecognized or inherited APFS ACL entry on Root login config.",
    );
  }
  const principal = match[1] ?? "";
  const action = match[2] === "deny" ? "deny" : "allow";
  const permissions = (match[3] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (
    permissions.length === 0 ||
    permissions.some(
      (item) => item === "inherited" || !aclPermissionTokenPattern.test(item),
    )
  ) {
    return ruleRefusal(
      "Unrecognized or inherited APFS ACL entry on Root login config.",
    );
  }
  return ruleValue({ principal, action, permissions });
}

function parseMacOsAclOutput(stdout: string): RuleCheck<readonly AclEntry[]> {
  const nonEmptyLines = stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length === 0) {
    return ruleRefusal(
      "Failed to inspect APFS ACL entries on Root login config.",
    );
  }
  const entries: AclEntry[] = [];
  for (const line of nonEmptyLines.slice(1)) {
    const parsed = parseMacOsAclLine(line);
    if (!parsed.ok) return parsed;
    entries.push(parsed.value);
  }
  return ruleValue(entries);
}

function createMacOsAclReader(lsExecutable: string): ReadAcl {
  return async (filePath, signal): Promise<RuleCheck<readonly AclEntry[]>> => {
    try {
      const result = await runProcessGroup({
        executable: lsExecutable,
        args: ["-lde", filePath],
        env: processGroupEnvironment(),
        timeoutMilliseconds: 5_000,
        shutdownMilliseconds: 1_000,
        outputLimitBytes: 16_384,
        signal,
      });
      if (
        result.aborted ||
        result.timedOut ||
        result.signalCode !== null ||
        result.exitCode !== 0 ||
        result.stdoutTruncated ||
        result.stderrTruncated
      )
        return ruleRefusal(
          "Failed to inspect APFS ACL entries on Root login config.",
        );
      return parseMacOsAclOutput(result.stdout);
    } catch {
      return ruleRefusal("Failed to invoke ls to inspect APFS ACL entries.");
    }
  };
}

function verifyAclEntries(
  entries: readonly AclEntry[],
  expectedAclPrincipal?: string,
): RuleCheck<true> {
  for (const entry of entries) {
    if (entry.action !== "allow")
      return ruleRefusal("Root login config has a deny APFS ACL entry.");
    if (entry.permissions.length !== 1 || entry.permissions[0] !== "read")
      return ruleRefusal(
        "Root login config has a non-read or writable APFS ACL entry.",
      );
  }
  if (expectedAclPrincipal !== undefined) {
    if (entries.length !== 1 || entries[0]?.principal !== expectedAclPrincipal)
      return ruleRefusal(
        `Root login config APFS ACL must grant read only to ${expectedAclPrincipal}.`,
      );
  } else if (entries.length > 1) {
    return ruleRefusal(
      "Root login config must have at most one read-only APFS ACL entry.",
    );
  }
  return ruleValue(true);
}

async function readBoundedHandleText(
  handle: Awaited<ReturnType<typeof open>>,
  size: number,
): Promise<string> {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const readResult = await handle.read(buffer, offset, size - offset, offset);
    if (readResult.bytesRead === 0) break;
    offset += readResult.bytesRead;
  }
  return buffer.subarray(0, offset).toString("utf8");
}

async function inspectAndReadConfigHandle(
  handle: Awaited<ReturnType<typeof open>>,
  request: RootConfigRequest,
): Promise<RuleCheck<string>> {
  const stats = await handle.stat();
  if (!stats.isFile())
    return ruleRefusal("Root login config must be a regular file.");
  if (stats.size > maxConfigBytes)
    return ruleRefusal("Root login config exceeds the 64 KiB size limit.");
  if (stats.uid !== request.expectedUid)
    return ruleRefusal("Root login config is not owned by expected UID.");
  if ((stats.mode & 0o7777) !== exactConfigMode)
    return ruleRefusal("Root login config must have exact file mode 0400.");
  const aclReader =
    request.readAcl ??
    createMacOsAclReader(request.lsExecutable ?? join("/", "bin", "ls"));
  const aclResult = await aclReader(request.configPath, request.signal);
  if (!aclResult.ok) return aclResult;
  const aclCheck = verifyAclEntries(
    aclResult.value,
    request.expectedAclPrincipal,
  );
  if (!aclCheck.ok) return aclCheck;
  return ruleValue(await readBoundedHandleText(handle, stats.size));
}

export async function readRootLoginConfig(
  request: RootConfigRequest,
): Promise<RuleCheck<RootLoginConfig>> {
  if (!isCanonicalAbsolutePath(request.configPath))
    return ruleRefusal(
      "Root login config path must be a canonical absolute path.",
    );
  const chainCheck = await verifyRootChain(
    request.configPath,
    request.expectedUid,
    request.rootChainBoundary,
    request.statAncestor,
  );
  if (!chainCheck.ok) return chainCheck;

  let handle;
  try {
    handle = await open(
      request.configPath,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    if (code === "ELOOP")
      return ruleRefusal(
        "Root login config must not be a symbolic link (O_NOFOLLOW refused).",
      );
    return ruleRefusal("Root login config could not be opened.");
  }

  let rawResult: RuleCheck<string>;
  try {
    rawResult = await inspectAndReadConfigHandle(handle, request);
  } finally {
    await handle.close();
  }
  if (!rawResult.ok) return rawResult;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawResult.value);
  } catch {
    return ruleRefusal("Root login config is not valid JSON.");
  }
  return parseRootLoginConfigPayload(parsed);
}

export async function checkExecutableCustody(
  executablePath: string,
  expectedUid: number,
  options: CustodyOptions = {},
): Promise<RuleCheck<string>> {
  if (!isCanonicalAbsolutePath(executablePath))
    return ruleRefusal(
      "Chromium executable path must be a canonical absolute path.",
    );
  const chainCheck = await verifyRootChain(
    executablePath,
    expectedUid,
    options.rootChainBoundary,
  );
  if (!chainCheck.ok) return chainCheck;

  let handle;
  try {
    handle = await open(
      executablePath,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    if (code === "ELOOP")
      return ruleRefusal(
        "Chromium executable must not be a symbolic link (O_NOFOLLOW refused).",
      );
    return ruleRefusal("Chromium executable could not be opened.");
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile())
      return ruleRefusal("Chromium executable must be a regular file.");
    if (stats.uid !== expectedUid)
      return ruleRefusal("Chromium executable is not owned by expected UID.");
    if ((stats.mode & writableBits) !== 0)
      return ruleRefusal("Chromium executable must not be writable.");
    if ((stats.mode & ownerExecuteBit) === 0)
      return ruleRefusal("Chromium executable must be executable by owner.");
    return ruleValue(executablePath);
  } finally {
    await handle.close();
  }
}
