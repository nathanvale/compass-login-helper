import { readdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { expectRules } from "./expect-rules.mjs";
import { withRuleDocs } from "./rule-docs.mjs";
import { knownString } from "./value-origin.mjs";

const localeNames = new Set(["localeCompare", "Collator"]);
const folding = new Set(["TemplateLiteral", "BinaryExpression"]);

function outermost(context, node) {
  return (
    !folding.has(node.parent?.type) ||
    knownString(context, node.parent) === undefined
  );
}

export default {
  rules: withRuleDocs({
    ...expectRules,
    "no-locale-compare": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          locale:
            "localeCompare and Intl.Collator tie distinct keys and follow the runtime collation. Repair: (a, b) => (a < b ? -1 : a > b ? 1 : 0)",
        },
      },
      create(context) {
        const report = (node, name) => {
          if (localeNames.has(name))
            context.report({ node, messageId: "locale" });
        };
        const constant = (node) => {
          if (outermost(context, node))
            report(node, knownString(context, node));
        };
        return {
          "MemberExpression[computed=false]"(node) {
            report(node.property, node.property.name);
          },
          "ObjectPattern > Property[computed=false]"(node) {
            report(node.key, node.key.name);
          },
          Literal: constant,
          TemplateLiteral: constant,
          "BinaryExpression[operator='+']": constant,
          "CallExpression[callee.property.name='join']": constant,
        };
      },
    },
    "no-loose-source-with-subjects": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: {
              exemptFiles: {
                type: "array",
                items: { type: "string" },
              },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          looseSource:
            "Source file {{name}} sits loose in src/ alongside subject folders. Repair: move it into a subject folder (src/<subject>/) or src/shared/; only {{exempt}} stay at src/ root once subject folders exist.",
        },
      },
      create(context) {
        const file = context.filename;
        if (file === "<input>" || file === "<text>") return {};
        const folder = dirname(file);
        if (resolve(folder) !== resolve(context.cwd, "src")) return {};
        const name = basename(file);
        const exemptList = context.options[0]?.exemptFiles ?? [
          "cli.ts",
          "commands.ts",
        ];
        if (new Set(exemptList).has(name)) return {};
        const hasSubjectFolder = readdirSync(folder, {
          withFileTypes: true,
        }).some((entry) => entry.isDirectory() && !entry.name.startsWith("."));
        if (!hasSubjectFolder) return {};
        const exempt = formatExemptFiles(exemptList);
        return {
          Program(node) {
            context.report({
              node,
              messageId: "looseSource",
              data: { name, exempt },
            });
          },
        };
      },
    },
  }),
};

function formatExemptFiles(files) {
  const paths = files.map((entry) => `src/${entry}`);
  if (paths.length === 0) return "no files";
  if (paths.length === 1) return paths[0];
  return `${paths.slice(0, -1).join(", ")} and ${paths.at(-1)}`;
}
