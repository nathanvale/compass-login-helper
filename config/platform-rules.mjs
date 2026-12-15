import { withRuleDocs } from "./rule-docs.mjs";

const hostRoots =
  /^\/(?:private|usr|var|tmp|etc|opt|Users|home|Library|System)(?:\/|$)/;

const platformNames =
  "APFS Biome Bun bun bun-types Darwin ESLint ext4 Fallow git Git GitHub JavaScript launchd libc Linux LogTape macOS Node npm POSIX systemd tsc tsgo TypeScript Ubuntu Unix V8 Windows AbortController AbortSignal ArrayBuffer instanceof Map Proxy queueMicrotask ReadableStream setImmediate setInterval setTimeout structuredClone TextDecoder TextEncoder typeof Uint8Array WeakMap WeakRef".split(
    " ",
  );
const platformMechanisms =
  "compiler, decoder, event loop, file system, filesystem, fsync, hard link, promise, rename, runner, runtime, symbolic link".split(
    ", ",
  );
const escaped = (text) => text.replace(/[.+-]/g, "\\$&");
export const platformForms = [
  new RegExp(
    String.raw`(?<![\w.-])(?:${platformNames.map(escaped).join("|")})(?![\w-])`,
  ),
  new RegExp(String.raw`\b(?:${platformMechanisms.join("|")})s?\b`, "i"),
  /<[\w/]+\.h>/,
  /\b(?:E[A-Z]{3,}|SIG[A-Z]{2,}|O_[A-Z]+|errno)\b/,
  /\b[a-z_]+\(\d\)/,
  /\/proc\b|\/dev\//,
  /\b(?:Object|Function|Array|Math|Date|JSON|Reflect|Promise|Symbol|Intl|Number|String)\.\w/,
  /\bnode:[a-z_/]+|\b[a-z]+Sync\b|\bprocess\.[a-z]+/,
];

export default {
  rules: withRuleDocs({
    "no-host-path-literal": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          host: '"{{path}}" names a folder on one host\'s filesystem, so the code fails on the other OS: /private/tmp exists only on macOS, and what sits under /usr/share differs between hosts. Repair: make a scratch folder with testFolder(prefix) from tests/support/test-folder.ts, or derive the system path from the host and check its precondition with a test-owned read.',
        },
      },
      create(context) {
        const report = (node, path) => {
          if (hostRoots.test(path))
            context.report({ node, messageId: "host", data: { path } });
        };
        return {
          Literal(node) {
            if (typeof node.value === "string") report(node, node.value);
          },
          TemplateLiteral(node) {
            report(
              node,
              node.quasis[0].value.cooked ?? node.quasis[0].value.raw,
            );
          },
        };
      },
    },
  }),
};
