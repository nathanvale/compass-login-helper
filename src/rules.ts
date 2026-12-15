export type RuleCheck<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

const inspectSymbol = Symbol.for("nodejs.util.inspect.custom");
const redactedLabel = "[REDACTED]";
const controlCharacterPattern = /\p{Cc}/u;
const minTimeoutMilliseconds = 1_000;
const maxTimeoutMilliseconds = 300_000;
const isoTimestampPattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function ruleRefusal(reason: string): RuleCheck<never> {
  return { ok: false, reason };
}

export function ruleValue<T>(value: T): RuleCheck<T> {
  return { ok: true, value };
}

export function readRuleEntry(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  if (!Object.hasOwn(value, key)) return undefined;
  return new Map(Object.entries(value)).get(key);
}

function hasRawOriginExtras(trimmed: string): boolean {
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\"))
    return true;
  const schemeSplit = trimmed.indexOf("://");
  if (schemeSplit <= 0) return false;
  const afterScheme = trimmed.slice(schemeSplit + 3);
  const slashIndex = afterScheme.indexOf("/");
  return slashIndex !== -1 && slashIndex !== afterScheme.length - 1;
}

function hasParsedOriginExtras(parsed: URL): boolean {
  return (
    (parsed.pathname !== "/" && parsed.pathname.length > 0) ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  );
}

export class PortalOrigin {
  readonly #origin: string;
  readonly value: string;
  readonly toString: () => string;
  readonly toJSON: () => string;

  private constructor(origin: string) {
    this.#origin = origin;
    this.value = origin;
    this.toString = (): string => this.#origin;
    this.toJSON = (): string => this.#origin;
  }

  static readonly parse = (raw: unknown): RuleCheck<PortalOrigin> => {
    if (typeof raw !== "string")
      return ruleRefusal("Portal origin must be a non-empty HTTPS origin.");
    if (controlCharacterPattern.test(raw))
      return ruleRefusal("Portal origin must not contain control characters.");
    const trimmed = raw.trim();
    if (trimmed.length === 0)
      return ruleRefusal("Portal origin must be a non-empty HTTPS origin.");
    if (hasRawOriginExtras(trimmed))
      return ruleRefusal(
        "Portal origin must not include a path, query, or fragment.",
      );
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return ruleRefusal("Portal origin is not a valid HTTPS origin.");
    }
    if (parsed.protocol !== "https:")
      return ruleRefusal("Portal origin must use the https protocol.");
    if (parsed.username.length > 0 || parsed.password.length > 0)
      return ruleRefusal("Portal origin must not include credentials.");
    if (hasParsedOriginExtras(parsed))
      return ruleRefusal(
        "Portal origin must not include a path, query, or fragment.",
      );
    return ruleValue(new PortalOrigin(parsed.origin));
  };
}

export class LoginPath {
  readonly #path: string;
  readonly value: string;
  readonly toString: () => string;
  readonly toJSON: () => string;

  private constructor(path: string) {
    this.#path = path;
    this.value = path;
    this.toString = (): string => this.#path;
    this.toJSON = (): string => this.#path;
  }

  static readonly parse = (raw: unknown): RuleCheck<LoginPath> => {
    if (typeof raw !== "string")
      return ruleRefusal("Login path must be a relative path starting with /.");
    const rawPathname = raw.split("?")[0] ?? "";
    const segments = rawPathname.split("/");
    if (
      !raw.startsWith("/") ||
      raw.startsWith("//") ||
      raw.includes("\\") ||
      raw.includes("#") ||
      segments.includes("..") ||
      /%2e|%2f|%5c/i.test(raw) ||
      controlCharacterPattern.test(raw)
    )
      return ruleRefusal(
        "Login path must be a safe relative path starting with / without traversal or control characters.",
      );
    let resolved: URL;
    try {
      resolved = new URL(raw, "https://compass.invalid");
    } catch {
      return ruleRefusal("Login path must be a valid relative path.");
    }
    if (resolved.origin !== "https://compass.invalid" || resolved.hash !== "")
      return ruleRefusal("Login path must stay on the Portal origin.");
    return ruleValue(new LoginPath(raw));
  };
}

function returnRedactedLabel(): string {
  return redactedLabel;
}

class RedactedSecretBase {
  readonly toString: () => string = returnRedactedLabel;
  readonly toJSON: () => string = returnRedactedLabel;
  readonly valueOf: () => string = returnRedactedLabel;
  readonly [inspectSymbol]: () => string = returnRedactedLabel;
}

export class RedactedPassword extends RedactedSecretBase {
  readonly #secret: string;
  readonly reveal: () => string;

  private constructor(secret: string) {
    super();
    this.#secret = secret;
    this.reveal = (): string => this.#secret;
  }

  static readonly parse = (raw: unknown): RuleCheck<RedactedPassword> => {
    if (typeof raw !== "string")
      return ruleRefusal("Portal password must be a non-empty string.");
    if (raw.length === 0 || controlCharacterPattern.test(raw))
      return ruleRefusal(
        "Portal password must be non-empty and free of control characters.",
      );
    return ruleValue(new RedactedPassword(raw));
  };
}

export class RedactedSession extends RedactedSecretBase {
  readonly #cookie: string;
  readonly reveal: () => string;

  private constructor(cookie: string) {
    super();
    this.#cookie = cookie;
    this.reveal = (): string => this.#cookie;
  }

  static readonly parse = (raw: unknown): RuleCheck<RedactedSession> => {
    if (typeof raw !== "string")
      return ruleRefusal("Session cookie must be a non-empty string.");
    const trimmed = raw.trim();
    if (trimmed.length === 0 || controlCharacterPattern.test(trimmed))
      return ruleRefusal(
        "Session cookie must be non-empty and free of control characters.",
      );
    return ruleValue(new RedactedSession(trimmed));
  };
}

export class TimeoutMilliseconds {
  readonly #milliseconds: number;
  readonly value: number;

  private constructor(milliseconds: number) {
    this.#milliseconds = milliseconds;
    this.value = this.#milliseconds;
  }

  static readonly parse = (raw: unknown): RuleCheck<TimeoutMilliseconds> => {
    if (
      typeof raw !== "number" ||
      !Number.isSafeInteger(raw) ||
      raw < minTimeoutMilliseconds ||
      raw > maxTimeoutMilliseconds
    )
      return ruleRefusal(
        `Timeout must be an integer between ${String(minTimeoutMilliseconds)} and ${String(maxTimeoutMilliseconds)} milliseconds.`,
      );
    return ruleValue(new TimeoutMilliseconds(raw));
  };
}

export class IsoTimestamp {
  readonly #timestamp: string;
  readonly value: string;
  readonly toString: () => string;
  readonly toJSON: () => string;

  private constructor(timestamp: string) {
    this.#timestamp = timestamp;
    this.value = timestamp;
    this.toString = (): string => this.#timestamp;
    this.toJSON = (): string => this.#timestamp;
  }

  static readonly parse = (raw: unknown): RuleCheck<IsoTimestamp> => {
    if (typeof raw !== "string" || !isoTimestampPattern.test(raw))
      return ruleRefusal(
        "Timestamp must be an ISO 8601 UTC string ending with Z.",
      );
    if (Number.isNaN(Date.parse(raw)))
      return ruleRefusal("Timestamp is not a valid calendar date.");
    return ruleValue(new IsoTimestamp(raw));
  };

  static readonly fromDate = (date: Date): IsoTimestamp => {
    const parsed = IsoTimestamp.parse(date.toISOString());
    if (!parsed.ok) throw new Error(parsed.reason);
    return parsed.value;
  };
}

export function redactedSecretText(
  text: string,
  secrets: readonly string[],
): string {
  let output = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    output = output.split(secret).join(redactedLabel);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) output = output.split(encoded).join(redactedLabel);
    const base64 = Buffer.from(secret, "utf8").toString("base64");
    if (base64.length > 0 && base64 !== secret)
      output = output.split(base64).join(redactedLabel);
  }
  return output;
}
