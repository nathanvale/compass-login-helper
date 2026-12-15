import { randomBytes } from "node:crypto";
import { constants, lstatSync, unlinkSync } from "node:fs";
import { link, lstat, open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RuleCheck } from "./rules.ts";
import {
  IsoTimestamp,
  readRuleEntry,
  ruleRefusal,
  ruleValue,
} from "./rules.ts";

const maxLockBytes = 1_024;
const maxBreakerBytes = 65_536;
const stateFileMode = 0o600;

type HelperLock = {
  readonly release: () => Promise<void>;
  readonly releaseSync: () => void;
};

export type CircuitOpenCause =
  | "corrupt-state"
  | "mfa-wall"
  | "captcha-wall"
  | "selector-drift"
  | "unexpected-origin"
  | "credentials-rejected"
  | "tls-error"
  | "timeout"
  | "keychain-error"
  | "browser-error";

type CircuitBreakerState =
  | { readonly kind: "closed" }
  | {
      readonly kind: "open";
      readonly cause: CircuitOpenCause;
      readonly openedAt: IsoTimestamp;
    };

const validCauses: ReadonlySet<string> = new Set<CircuitOpenCause>([
  "corrupt-state",
  "mfa-wall",
  "captcha-wall",
  "selector-drift",
  "unexpected-origin",
  "credentials-rejected",
  "tls-error",
  "timeout",
  "keychain-error",
  "browser-error",
]);

function parseCircuitOpenCause(raw: unknown): CircuitOpenCause | null {
  if (typeof raw !== "string" || !validCauses.has(raw)) return null;
  switch (raw) {
    case "corrupt-state":
    case "mfa-wall":
    case "captcha-wall":
    case "selector-drift":
    case "unexpected-origin":
    case "credentials-rejected":
    case "tls-error":
    case "timeout":
    case "keychain-error":
    case "browser-error":
      return raw;
    default:
      return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Reflect.get(Object(error), "code") === "EPERM";
  }
}

async function readBoundedFileText(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
): Promise<string | null> {
  const stats = await handle.stat();
  if (!stats.isFile() || stats.size > maxBytes) return null;
  const buffer = Buffer.alloc(stats.size);
  let offset = 0;
  while (offset < stats.size) {
    const result = await handle.read(
      buffer,
      offset,
      stats.size - offset,
      offset,
    );
    if (result.bytesRead === 0) break;
    offset += result.bytesRead;
  }
  return buffer.subarray(0, offset).toString("utf8");
}

async function inspectStaleLockInode(
  lockFilePath: string,
): Promise<number | null> {
  let initialStats;
  try {
    initialStats = await lstat(lockFilePath);
  } catch {
    return null;
  }
  if (!initialStats.isFile()) return null;

  let handle;
  try {
    handle = await open(
      lockFilePath,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch {
    return null;
  }

  let text: string | null;
  let handleIno: number;
  try {
    const handleStats = await handle.stat();
    if (!handleStats.isFile() || handleStats.ino !== initialStats.ino)
      return null;
    handleIno = handleStats.ino;
    text = await readBoundedFileText(handle, maxLockBytes);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
  if (text === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const pid = readRuleEntry(parsed, "pid");
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
    return null;
  return isProcessAlive(pid) ? null : handleIno;
}

async function writeSyncedTempFile(
  tempPath: string,
  payload: string,
): Promise<number | null> {
  let handle;
  try {
    handle = await open(
      tempPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      stateFileMode,
    );
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    const fileStats = await handle.stat();
    await handle.close();
    handle = undefined;
    return fileStats.ino;
  } catch {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    return null;
  }
}

async function createTempLockFile(
  lockFilePath: string,
): Promise<
  | { readonly ok: true; readonly tempPath: string; readonly ino: number }
  | { readonly ok: false }
> {
  const tempPath = join(
    dirname(lockFilePath),
    `.lock.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const payload = `${JSON.stringify({
    pid: process.pid,
    createdAt: new Date().toISOString(),
  })}\n`;
  const ino = await writeSyncedTempFile(tempPath, payload);
  return ino === null ? { ok: false } : { ok: true, tempPath, ino };
}

async function tryLinkLock(
  tempPath: string,
  lockFilePath: string,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly exists: boolean }
> {
  try {
    await link(tempPath, lockFilePath);
    return { ok: true };
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    return { ok: false, exists: code === "EEXIST" };
  }
}

function unlinkLockIfSameInode(
  lockFilePath: string,
  expectedIno: number,
): void {
  try {
    const currentStats = lstatSync(lockFilePath, { throwIfNoEntry: false });
    if (currentStats !== undefined && currentStats.ino === expectedIno) {
      unlinkSync(lockFilePath);
    }
  } catch {
    return;
  }
}

export async function helperLock(
  lockFilePath: string,
): Promise<RuleCheck<HelperLock>> {
  const temp = await createTempLockFile(lockFilePath);
  if (!temp.ok) {
    return ruleRefusal("Helper lock file could not be created.");
  }

  let linked: Awaited<ReturnType<typeof tryLinkLock>>;
  try {
    linked = await tryLinkLock(temp.tempPath, lockFilePath);
    if (!linked.ok && linked.exists) {
      const staleIno = await inspectStaleLockInode(lockFilePath);
      if (staleIno !== null) {
        unlinkLockIfSameInode(lockFilePath, staleIno);
        linked = await tryLinkLock(temp.tempPath, lockFilePath);
      }
    }
  } finally {
    await unlink(temp.tempPath).catch(() => undefined);
  }

  if (!linked.ok) {
    if (linked.exists)
      return ruleRefusal("Helper lock is already held by another login run.");
    return ruleRefusal("Helper lock file could not be created.");
  }

  let released = false;
  return ruleValue({
    release(): Promise<void> {
      if (released) return Promise.resolve();
      released = true;
      unlinkLockIfSameInode(lockFilePath, temp.ino);
      return Promise.resolve();
    },
    releaseSync(): void {
      if (released) return;
      released = true;
      unlinkLockIfSameInode(lockFilePath, temp.ino);
    },
  });
}

function parseBreakerPayload(raw: unknown): CircuitBreakerState | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const kind = readRuleEntry(raw, "kind");
  if (kind === "closed") return { kind: "closed" };
  if (kind === "open") {
    const cause = parseCircuitOpenCause(readRuleEntry(raw, "cause"));
    const openedAt = IsoTimestamp.parse(readRuleEntry(raw, "openedAt"));
    if (cause === null || !openedAt.ok) return null;
    return { kind: "open", cause, openedAt: openedAt.value };
  }
  return null;
}

export async function readCircuitBreaker(
  filePath: string,
  now: () => IsoTimestamp,
): Promise<CircuitBreakerState> {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (Reflect.get(Object(error), "code") === "ENOENT") {
      try {
        const parentStats = await stat(dirname(filePath));
        if (parentStats.isDirectory()) return { kind: "closed" };
      } catch {
        return { kind: "open", cause: "corrupt-state", openedAt: now() };
      }
    }
    return { kind: "open", cause: "corrupt-state", openedAt: now() };
  }

  let text: string | null;
  try {
    text = await readBoundedFileText(handle, maxBreakerBytes);
  } catch {
    return { kind: "open", cause: "corrupt-state", openedAt: now() };
  } finally {
    await handle.close();
  }
  if (text === null)
    return { kind: "open", cause: "corrupt-state", openedAt: now() };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "open", cause: "corrupt-state", openedAt: now() };
  }
  const state = parseBreakerPayload(parsed);
  return state ?? { kind: "open", cause: "corrupt-state", openedAt: now() };
}

export async function recordCircuitBreaker(
  filePath: string,
  state: CircuitBreakerState,
): Promise<RuleCheck<true>> {
  const payload =
    state.kind === "closed"
      ? `${JSON.stringify({ kind: "closed" })}\n`
      : `${JSON.stringify({ kind: "open", cause: state.cause, openedAt: state.openedAt.value })}\n`;
  const tempPath = join(
    dirname(filePath),
    `.breaker.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const ino = await writeSyncedTempFile(tempPath, payload);
  if (ino === null) {
    return ruleRefusal(
      "Circuit breaker state could not be persisted atomically.",
    );
  }
  try {
    await rename(tempPath, filePath);
    return ruleValue(true);
  } catch {
    await unlink(tempPath).catch(() => undefined);
    return ruleRefusal(
      "Circuit breaker state could not be persisted atomically.",
    );
  }
}

export async function runCircuitReset(
  filePath: string,
): Promise<RuleCheck<true>> {
  return await recordCircuitBreaker(filePath, { kind: "closed" });
}
