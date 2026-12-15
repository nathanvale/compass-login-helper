import { relative, resolve } from "node:path";
import { withRuleDocs } from "./rule-docs.mjs";
import { importedName, scopeEntry } from "./value-origin.mjs";

const boundedWaitOwners = new Set([
  "tests/support/bounded-wait.ts",
  "packages/test-support/tests/support/bounded-wait.ts",
]);
const testRunReportFile = "tests/support/test-run-report.ts";
const globalObjectNames = new Set(["globalThis", "global"]);
const testApiNames = new Set(["test", "it", "describe"]);
const typeWrappers = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression",
]);
const traceDepth = 8;

const bare = (node) =>
  typeWrappers.has(node?.type) ? bare(node.expression) : node;
const staticKey = (node) => {
  if (node?.type === "Literal" && typeof node.value === "string")
    return node.value;
  return node?.type === "TemplateLiteral" && node.expressions.length === 0
    ? node.quasis[0].value.cooked
    : undefined;
};
const memberKey = (member) =>
  member.computed ? staticKey(member.property) : member.property.name;
const propertyKey = (property) =>
  property.computed
    ? staticKey(property.key)
    : (staticKey(property.key) ?? property.key.name);
const extend = (path, keys) =>
  path === undefined || keys === undefined
    ? undefined
    : { root: path.root, keys: [...path.keys, ...keys] };

function keysToPattern(declarator, identifier) {
  const keys = [];
  let current = identifier;
  while (current !== declarator.id) {
    const parent = current.parent;
    if (parent?.type === "AssignmentPattern" && parent.left === current) {
      current = parent;
      continue;
    }
    if (parent?.type !== "Property" || parent.value !== current)
      return undefined;
    const key = propertyKey(parent);
    if (key === undefined) return undefined;
    keys.unshift(key);
    current = parent.parent;
  }
  return keys;
}

const importPath = (definition) => {
  const root = definition.parent.source.value;
  const name = importedName(definition.node);
  return { root, keys: name === undefined ? [] : [name] };
};

function identifierPath(context, node, depth) {
  const definition = scopeEntry(context, node)?.defs[0];
  if (definition === undefined)
    return globalObjectNames.has(node.name)
      ? { root: "global", keys: [] }
      : { root: "global", keys: [node.name] };
  if (definition.type === "ImportBinding") return importPath(definition);
  if (definition.type !== "Variable" || !definition.node.init) return undefined;
  return extend(
    pathOf(context, definition.node.init, depth + 1),
    keysToPattern(definition.node, definition.name),
  );
}

function pathOf(context, node, depth = 0) {
  const inner = bare(node);
  if (inner === undefined || depth > traceDepth) return undefined;
  if (inner.type === "Identifier") return identifierPath(context, inner, depth);
  if (inner.type !== "MemberExpression") return undefined;
  const key = memberKey(inner);
  return key === undefined
    ? undefined
    : extend(pathOf(context, inner.object, depth + 1), [key]);
}

const isTestApi = (path) =>
  (path?.root === "bun:test" || path?.root === "global") &&
  testApiNames.has(path.keys[0]);
const isPromiseRace = (path) =>
  path?.root === "global" &&
  path.keys.length === 2 &&
  path.keys[0] === "Promise" &&
  path.keys[1] === "race";

function patternReads(context, declarator) {
  const reads = [];
  const visit = (pattern, keys) => {
    if (pattern?.type === "AssignmentPattern") visit(pattern.left, keys);
    if (pattern?.type !== "ObjectPattern") return;
    for (const property of pattern.properties) {
      if (property.type !== "Property") continue;
      const key = propertyKey(property);
      if (key === undefined) continue;
      reads.push({ node: property.key, keys: [...keys, key] });
      visit(property.value, [...keys, key]);
    }
  };
  visit(declarator.id, []);
  const source = pathOf(context, declarator.init);
  return reads.map(({ node, keys }) => ({
    node,
    path: extend(source, keys),
  }));
}

function readRule({ message, refuses, exempt }) {
  return {
    meta: { type: "problem", schema: [], messages: { refused: message } },
    create(context) {
      const file = relative(
        context.cwd,
        resolve(context.cwd, context.filename),
      ).replaceAll("\\", "/");
      if (exempt?.(file)) return {};
      const judge = (node, path) => {
        if (refuses(path)) context.report({ node, messageId: "refused" });
      };
      return {
        MemberExpression(node) {
          judge(node.property, pathOf(context, node));
        },
        "VariableDeclarator[id.type='ObjectPattern'][init]"(node) {
          for (const read of patternReads(context, node))
            judge(read.node, read.path);
        },
      };
    },
  };
}

export default {
  rules: withRuleDocs({
    "tests-no-only": readRule({
      message:
        "A committed .only on test, it or describe makes a run with --only skip every other test while it still reports green. Repair: delete .only before committing.",
      refuses: (path) =>
        isTestApi(path) &&
        path.keys.length > 1 &&
        path.keys.at(-1) === "only" &&
        !path.keys.slice(1, -1).includes("only"),
    }),
    "tests-use-bounded-wait": readRule({
      message:
        "A hand-written Promise.race in a test can leave its timer running or lose the slower promise's rejection. Repair: wait through boundedWait(events, { limitMilliseconds, what }) from tests/support/bounded-wait.ts (@repo/test-support in a Workspace repository), which clears its timer and names the limit when it runs out.",
      refuses: isPromiseRace,
      exempt: (file) =>
        boundedWaitOwners.has(file) || file === testRunReportFile,
    }),
  }),
};
