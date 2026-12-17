import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { kernelPinRefusalText, resolveKernelPin } from "./kernel-pin.ts";
import { type EntryRefusal, refusalOf, runEntry } from "./refusal-entry.ts";

type Bundle = {
  readonly output: string;
  readonly entry: string;
  readonly kind: "plain" | "executable";
};
type CurrentOutput = {
  readonly bytes: Buffer;
  readonly ownerExecutes: boolean;
};
type Staleness = "fresh" | "missing" | "changed" | "mode-lost";

const KERNEL = "agent-cli-kernel";
const SHEBANG = "#!/usr/bin/env -S bun --no-env-file";
const OWNER_EXECUTE = 0o100;
const EXECUTABLE_MODE = 0o755;
const BUNDLE_KEYS = new Set(["entry", "executable"]);
const USAGE = "Usage: bun scripts/build-bundles.ts [--check]\n";
const REBUILD =
  "run bun install --frozen-lockfile, then bun run build:bundles.";

class Refusal extends Error {
  readonly code: string;
  readonly repair: string;

  constructor(code: string, message: string, repair: string) {
    super(message);
    this.code = code;
    this.repair = repair;
  }
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  return new Map(Object.entries(value)).get(key);
}

function readJson(root: string, file: string): unknown {
  try {
    return Bun.JSONC.parse(readFileSync(join(root, file), "utf8"));
  } catch (error) {
    throw new Error(
      `${file} cannot be read as JSON: ${error instanceof Error ? error.message : String(error)}. Repair: restore ${file}, then run this script again.`,
      { cause: error },
    );
  }
}

function plainPath(path: string, extension: string): boolean {
  return (
    path.endsWith(extension) &&
    !path.startsWith("/") &&
    !/[\\\0]/.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

const SHAPE_REFUSAL = `package.json "bundles" is not an object from output .mjs paths to entry .ts paths, or to { "entry": <entry .ts path> } with optional "executable": true or false, each path relative to the repository root. Repair: write it as { "<folder>/dist/<name>.mjs": "<folder>/src/<name>.ts" }, or { "<folder>/dist/<name>.mjs": { "entry": "<folder>/src/<name>.ts", "executable": true } } for a bundle that runs by its own path, then run this script again.`;

function readBundle(output: string, listed: unknown): Bundle {
  if (typeof listed === "string") return readFields(output, listed, false, []);
  const keys =
    typeof listed === "object" && listed !== null ? Object.keys(listed) : [];
  const executable = keys.includes("executable")
    ? field(listed, "executable")
    : false;
  return readFields(output, field(listed, "entry"), executable, keys);
}

function readFields(
  output: string,
  entry: unknown,
  executable: unknown,
  keys: readonly string[],
): Bundle {
  if (
    typeof entry !== "string" ||
    typeof executable !== "boolean" ||
    keys.some((key) => !BUNDLE_KEYS.has(key)) ||
    !plainPath(output, ".mjs") ||
    !plainPath(entry, ".ts")
  )
    throw new Error(SHAPE_REFUSAL);
  return { output, entry, kind: executable ? "executable" : "plain" };
}

function readBundles(manifest: unknown): Bundle[] {
  const listed = field(manifest, "bundles");
  if (listed === undefined) return [];
  if (typeof listed !== "object" || listed === null || Array.isArray(listed))
    throw new Error(SHAPE_REFUSAL);
  return Object.entries(listed)
    .map(([output, value]: [string, unknown]) => readBundle(output, value))
    .toSorted((a, b) => (a.output < b.output ? -1 : 1));
}

function pinnedKernelCommit(manifest: unknown): string {
  const resolved = resolveKernelPin(
    new Map(
      typeof manifest === "object" && manifest !== null
        ? Object.entries(manifest)
        : [],
    ),
  );
  if (resolved.status === "resolved") return resolved.commit;
  if (
    (resolved.status === "missing" || resolved.status === "invalid") &&
    resolved.source.kind === "dependency"
  )
    throw new Refusal(
      "bundle_kernel_mismatch",
      `package.json does not pin dependencies["${KERNEL}"] to a full 40-character commit, so no bundle can be stamped.`,
      `pin ${KERNEL} to a full commit, then ${REBUILD}`,
    );
  const { cause, repair } = kernelPinRefusalText(resolved);
  throw new Refusal(
    "bundle_kernel_mismatch",
    `${cause}, so no bundle can be stamped.`,
    `${repair}, then ${REBUILD}`,
  );
}

function kernelCommit(root: string, manifest: unknown): string {
  const pinned = pinnedKernelCommit(manifest);
  const lock =
    lstatSync(join(root, "bun.lock"), { throwIfNoEntry: false })?.isFile() ===
    true
      ? readJson(root, "bun.lock")
      : undefined;
  const resolution = field(field(lock, "packages"), KERNEL);
  const resolved: unknown = Array.isArray(resolution) ? resolution[0] : "";
  const commit =
    typeof resolved === "string"
      ? /#([0-9a-f]{7,40})$/.exec(resolved)?.[1]
      : undefined;
  if (commit === undefined || !pinned.startsWith(commit))
    throw new Refusal(
      "bundle_kernel_mismatch",
      `package.json pins ${KERNEL} at ${pinned}, and bun.lock resolves ${commit ?? `no ${KERNEL} commit`}.`,
      `run bun install so bun.lock resolves the pinned commit, then ${REBUILD}`,
    );
  return pinned;
}

function requireEntries(root: string, bundles: readonly Bundle[]): void {
  const missing = bundles
    .map(({ entry }) => entry)
    .filter(
      (entry) =>
        lstatSync(join(root, entry), { throwIfNoEntry: false })?.isFile() !==
        true,
    );
  if (missing.length > 0)
    throw new Refusal(
      "bundle_entry_missing",
      `No entry file at ${missing.join(", ")}.`,
      `create each entry, or remove its bundle from package.json "bundles", then run bun run build:bundles.`,
    );
}

async function render(
  root: string,
  { entry, kind }: Bundle,
  stamp: string,
): Promise<Buffer> {
  const built = await Bun.build({
    entrypoints: [join(root, entry)],
    target: "bun",
    format: "esm",
    minify: true,
    sourcemap: "none",
    banner: stamp,
    throw: false,
  });
  const [output] = built.outputs;
  if (!built.success || built.outputs.length !== 1 || output === undefined)
    throw new Error(
      `Bun.build cannot bundle ${entry} into one file: ${built.logs.map((log) => log.message).join("; ") || `${built.outputs.length} outputs`}. Repair: fix ${entry}, then run bun run build:bundles.`,
    );
  const text = await output.text();
  if (kind === "plain") return Buffer.from(text);
  const withoutSourceShebang = text.startsWith("#!")
    ? text.slice(text.indexOf("\n") + 1)
    : text;
  return Buffer.from(`${SHEBANG}\n${withoutSourceShebang}`);
}

function readOutput(root: string, output: string): CurrentOutput | undefined {
  const path = join(root, output);
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) return undefined;
  if (!found.isFile())
    throw new Error(
      `${output} is not a regular file. Repair: remove it, then run bun run build:bundles.`,
    );
  return {
    bytes: readFileSync(path),
    ownerExecutes: (found.mode & OWNER_EXECUTE) !== 0,
  };
}

function staleness(found: {
  readonly kind: Bundle["kind"];
  readonly rendered: Buffer;
  readonly current: CurrentOutput | undefined;
}): Staleness {
  if (found.current === undefined) return "missing";
  if (!found.current.bytes.equals(found.rendered)) return "changed";
  if (found.kind === "executable" && !found.current.ownerExecutes)
    return "mode-lost";
  return "fresh";
}

function staleName(output: string, stale: Exclude<Staleness, "fresh">): string {
  switch (stale) {
    case "missing":
      return `${output} (missing)`;
    case "changed":
      return output;
    case "mode-lost":
      return `${output} (not executable)`;
    default: {
      const unhandled: never = stale;
      return unhandled;
    }
  }
}

async function buildBundles(root: string, check: boolean): Promise<string> {
  const manifest = readJson(root, "package.json");
  const bundles = readBundles(manifest);
  if (bundles.length === 0) return "No bundles are listed in package.json.";
  const stamp = `// bundle: ${KERNEL}@${kernelCommit(root, manifest)}`;
  requireEntries(root, bundles);
  const changed: string[] = [];
  for (const bundle of bundles) {
    const rendered = await render(root, bundle, stamp);
    const current = readOutput(root, bundle.output);
    const stale = staleness({ kind: bundle.kind, rendered, current });
    if (stale === "fresh") continue;
    changed.push(staleName(bundle.output, stale));
    if (check) continue;
    const path = join(root, bundle.output);
    mkdirSync(dirname(path), { recursive: true });
    if (stale !== "mode-lost") writeFileSync(path, rendered);
    if (bundle.kind === "executable") chmodSync(path, EXECUTABLE_MODE);
  }
  if (check && changed.length > 0)
    throw new Refusal(
      "bundle_stale",
      `Stale bundles: ${changed.join(", ")}.`,
      REBUILD,
    );
  const count = `${bundles.length} bundle${bundles.length === 1 ? "" : "s"}`;
  if (check) return `Verified ${count} up to date.`;
  return `Built ${count}; rewrote ${changed.length === 0 ? "none" : changed.join(", ")}.`;
}

const bundlesRefusal: EntryRefusal = {
  check: "build-bundles",
  repair:
    "resolve the file or kernel error the message names, then run bun run build:bundles again from the repository root.",
  exitCode: 2,
};

async function main(args: readonly string[], root: string): Promise<number> {
  const check = args.length === 1 && args[0] === "--check";
  if (args.length > 0 && !check) {
    process.stderr.write(USAGE);
    return 2;
  }
  try {
    process.stdout.write(`${await buildBundles(root, check)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof Refusal) {
      process.stderr.write(
        `${error.code}: ${error.message}\nRepair: ${error.repair}\n`,
      );
      return 1;
    }
    process.stderr.write(`${refusalOf(error, bundlesRefusal)}\n`);
    return 2;
  }
}

if (import.meta.main)
  await runEntry(bundlesRefusal, () =>
    main(process.argv.slice(2), process.cwd()),
  );
