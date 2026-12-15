import { withRuleDocs } from "./rule-docs.mjs";
import {
  bareParent,
  importedName,
  origin,
  scopeEntry,
} from "./value-origin.mjs";

const forbiddenLabels = new Map([
  ["bun:spawn", "Bun.spawn"],
  ["bun:spawnSync", "Bun.spawnSync"],
  ["bun:$", "Bun Shell ($)"],
  ["process:exit", "process.exit"],
  ["process:reallyExit", "process.reallyExit"],
]);
const exitLabels = new Set(["process.exit", "process.reallyExit"]);
const spawnLabels = new Set(["Bun.spawn", "Bun.spawnSync"]);
const directGlobalMethods = new Map([
  ["Bun", new Set(["spawn", "spawnSync"])],
  ["process", new Set(["exit"])],
]);
const directBunImports = new Set(["spawn", "spawnSync"]);

const forbiddenLabel = (resolved) =>
  resolved
    ? forbiddenLabels.get(`${resolved.module}:${resolved.name}`)
    : undefined;

const isPlainMember = (node) =>
  node?.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier";

const isDirectGlobalCall = (context, callee) => {
  if (!isPlainMember(callee)) return false;
  if (!directGlobalMethods.get(callee.object.name)?.has(callee.property.name))
    return false;
  return !scopeEntry(context, callee.object)?.defs.length;
};

const isBunImportDef = (def) =>
  def?.type === "ImportBinding" &&
  def.node.type === "ImportSpecifier" &&
  def.parent.source.value === "bun";

const isDirectBunImportCall = (context, callee) => {
  if (callee?.type !== "Identifier") return false;
  const def = scopeEntry(context, callee)?.defs[0];
  return isBunImportDef(def) && directBunImports.has(importedName(def.node));
};

const isDirectFallowCall = (context, callee) =>
  isDirectGlobalCall(context, callee) || isDirectBunImportCall(context, callee);

const isDirectCallSite = (context, node) =>
  node.parent?.type === "CallExpression" &&
  node.parent.callee === node &&
  isDirectFallowCall(context, node);

const isAliasedDeclaratorInit = (node) => {
  const outer = bareParent(node);
  return (
    outer.parent?.type === "VariableDeclarator" &&
    outer.parent.init === outer &&
    outer.parent.id.type === "Identifier"
  );
};

const calledArguments = (node) => {
  const outer = bareParent(node);
  const call = outer.parent;
  return call?.type === "CallExpression" && call.callee === outer
    ? call.arguments
    : [];
};

const keyName = (property) => property.key.name ?? property.key.value;

const isTrueLiteral = (node) => node.type === "Literal" && node.value === true;

const isDetachedProperty = (property) =>
  property.type === "Property" &&
  !property.computed &&
  keyName(property) === "detached" &&
  isTrueLiteral(property.value);

const isDetachedCall = (node) =>
  calledArguments(node).some(
    (argument) =>
      argument.type === "ObjectExpression" &&
      argument.properties.some(isDetachedProperty),
  );

const isInTypeQuery = (node) => {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "TSTypeQuery") return true;
    if (current.type !== "TSQualifiedName") return false;
  }
  return false;
};

const isValueRef = (ref) =>
  !ref.init && ref.isValueReference !== false && !isInTypeQuery(ref.identifier);

const isValueReference = (context, identifier) =>
  Boolean(
    scopeEntry(context, identifier)?.references.some(
      (ref) => ref.identifier === identifier && isValueRef(ref),
    ),
  );

const hasValueUse = (context, identifier) =>
  Boolean(scopeEntry(context, identifier)?.references.some(isValueRef));

const patternCollectors = new Map([
  [
    "Identifier",
    (pattern, list) => {
      list.push(pattern);
    },
  ],
  [
    "AssignmentPattern",
    (pattern, list) => {
      collectBoundIdentifiers(pattern.left, list);
    },
  ],
  [
    "ObjectPattern",
    (pattern, list) => {
      for (const property of pattern.properties)
        collectBoundIdentifiers(
          property.type === "RestElement" ? property.argument : property.value,
          list,
        );
    },
  ],
]);

function collectBoundIdentifiers(pattern, list = []) {
  patternCollectors.get(pattern?.type)?.(pattern, list);
  return list;
}

const spawnRefusals = {
  every: (context, node) =>
    !(isDirectCallSite(context, node) || isAliasedDeclaratorInit(node)),
  detached: (_context, node, what) =>
    spawnLabels.has(what) && isDetachedCall(node),
  none: () => false,
};

const exitRefused = (context, node, fallowGatesExit) =>
  !isAliasedDeclaratorInit(node) &&
  !(fallowGatesExit && isDirectCallSite(context, node));

const refusedAt = (context, node, what, options) =>
  exitLabels.has(what)
    ? exitRefused(context, node, options.directExit === "fallow")
    : spawnRefusals[options.spawns](context, node, what);

const boundRefused = (what, spawns) =>
  spawns === "every" || exitLabels.has(what);

const messageFor = (what, spawns) =>
  spawns === "detached" && !exitLabels.has(what) ? "detached" : "bypass";

export default {
  rules: withRuleDocs({
    "process-runner-only": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: {
              spawns: { enum: ["every", "detached", "none"] },
              directExit: { enum: ["fallow", "refused"] },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          bypass:
            "{{what}} bypasses the Process runner outside scripts/process-runner.ts. Repair: route process spawns through scripts/process-runner.ts, or set process.exitCode and return instead of calling {{what}}.",
          detached:
            "{{what}} with detached: true starts a process group that outlives a test that fails or times out before stopping it. Repair: start the child with startChild from the Process runner (scripts/process-runner.ts, or @repo/test-support in a Workspace), which stops every group it started when the test file ends.",
        },
      },
      create(context) {
        const options = { spawns: "every", ...context.options[0] };
        const { spawns } = options;
        const report = (node, what) =>
          context.report({
            node,
            messageId: messageFor(what, spawns),
            data: { what },
          });
        const checkReference = (node) => {
          const what = forbiddenLabel(origin(context, node));
          if (what && refusedAt(context, node, what, options))
            report(node, what);
        };
        const checkBound = (identifier) => {
          const what = forbiddenLabel(origin(context, identifier));
          if (what && boundRefused(what, spawns)) report(identifier, what);
        };
        return {
          MemberExpression: checkReference,
          Identifier(node) {
            if (isValueReference(context, node)) checkReference(node);
          },
          VariableDeclarator(node) {
            for (const identifier of collectBoundIdentifiers(node.id))
              if (!hasValueUse(context, identifier)) checkBound(identifier);
          },
        };
      },
    },
  }),
};
