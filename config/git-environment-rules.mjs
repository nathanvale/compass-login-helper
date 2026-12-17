import { withRuleDocs } from "./rule-docs.mjs";
import { scopeEntry } from "./value-origin.mjs";

const defaultHelpers = [
  "gitEnvironment",
  "withoutRepositoryLocation",
  "stagedEnvironment",
];
const bunSpawns = new Set(["spawn", "spawnSync"]);
const runnerSpawns = new Set([
  "startChild",
  "startChildSession",
  "spawnBounded",
]);
const typeWrappers = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);
const repair =
  "Repair: pass env: gitEnvironment(process.env) or env: withoutRepositoryLocation(process.env) from scripts/git-environment.ts, so GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and the hook variables from a calling git never reach this git.";

const isGitArgv = (node) =>
  node?.type === "ArrayExpression" &&
  node.elements[0]?.type === "Literal" &&
  node.elements[0].value === "git";

const memberName = (node) =>
  node.computed ? node.property.value : node.property.name;

const calleeName = (callee) => {
  if (callee.type === "Identifier") return callee.name;
  return callee.type === "MemberExpression" ? memberName(callee) : undefined;
};

const inheritedEnvironmentOwners = new Set(["process", "Bun"]);

const isProcessEnv = (node) =>
  node.type === "MemberExpression" &&
  node.object.type === "Identifier" &&
  inheritedEnvironmentOwners.has(node.object.name) &&
  memberName(node) === "env";

const isBunSpawn = (callee) =>
  callee.type === "MemberExpression" &&
  callee.object.type === "Identifier" &&
  callee.object.name === "Bun" &&
  bunSpawns.has(memberName(callee));

const isSpawn = (callee) =>
  isBunSpawn(callee) ||
  (callee.type === "Identifier" && runnerSpawns.has(callee.name));

const isObjectCall = (node, name) =>
  node?.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === "Object" &&
  memberName(node.callee) === name;

function keptEntries(node, next) {
  let entries = node;
  while (
    entries?.type === "CallExpression" &&
    entries.callee.type === "MemberExpression" &&
    memberName(entries.callee) === "filter"
  )
    entries = entries.callee.object;
  return (
    isObjectCall(entries, "entries") &&
    entries.arguments[0] !== undefined &&
    next(entries.arguments[0])
  );
}

const readsInheritedGitVariable = (node) =>
  node.type === "MemberExpression" &&
  isProcessEnv(node.object) &&
  String(memberName(node)).startsWith("GIT_");

const keyName = (property) =>
  property.computed ? property.key.value : property.key.name;

const environmentProperty = (options) =>
  options.properties.find(
    (property) => property.type === "Property" && keyName(property) === "env",
  );

const strippedBy = {
  CallExpression: (node, next, { helpers }) =>
    helpers.has(calleeName(node.callee)) ||
    (isObjectCall(node, "fromEntries") && keptEntries(node.arguments[0], next)),
  ObjectExpression: (node, next) =>
    node.properties.every((property) =>
      property.type === "SpreadElement"
        ? next(property.argument)
        : !readsInheritedGitVariable(property.value),
    ),
  LogicalExpression: (node, next) => next(node.left) && next(node.right),
  ConditionalExpression: (node, next) =>
    next(node.consequent) && next(node.alternate),
  Identifier: (node, next, { context }) => {
    const def = scopeEntry(context, node)?.defs[0];
    if (def === undefined) return node.name !== "undefined";
    if (def.type === "Variable" && def.node.id === def.name)
      return def.node.init ? next(def.node.init) : false;
    const pattern = def.name.parent;
    return def.type === "Parameter" &&
      pattern?.type === "AssignmentPattern" &&
      pattern.left === def.name
      ? next(pattern.right)
      : true;
  },
};

function spawnOptions(context, node) {
  if (node?.type !== "Identifier") return node;
  const def = scopeEntry(context, node)?.defs[0];
  const init =
    def?.type === "Variable" && def.node.id === def.name
      ? def.node.init
      : undefined;
  return init?.type === "ObjectExpression" ? init : node;
}

function judge(context, helpers, node, depth) {
  if (depth > 8) return true;
  const next = (inner) => judge(context, helpers, inner, depth + 1);
  if (typeWrappers.has(node.type)) return next(node.expression);
  if (isProcessEnv(node)) return false;
  const rule = strippedBy[node.type];
  return rule === undefined ? true : rule(node, next, { context, helpers });
}

const hardenedHelpers = new Set(["gitEnvironment", "stagedEnvironment"]);
const hardeningSets = new Set(["gitHardening"]);
const safetyKeys = ["GIT_OPTIONAL_LOCKS", "GIT_NO_LAZY_FETCH"];
const functionTypes = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const boundBy = new Map([
  ["spawn", "timeout"],
  ["spawnSync", "timeout"],
  ["startChild", "limitMilliseconds"],
  ["startChildSession", "limitMilliseconds"],
]);
const boundedByDefault = new Set(["spawnBounded"]);
const safetyRepair =
  "Repair: pass env: gitEnvironment(process.env) from scripts/git-environment.ts (or spread gitHardening, or write GIT_OPTIONAL_LOCKS and GIT_NO_LAZY_FETCH) and a bound (timeout for Bun.spawn and Bun.spawnSync, limitMilliseconds for startChild and startChildSession, the fourth argument of runProcess), in an options object literal at the call.";

const isRunProcess = (callee) =>
  callee.type === "Identifier" && callee.name === "runProcess";

const shared = (left, right) =>
  new Set([...left].filter((key) => right.has(key)));

function sharedByAll(sets) {
  let found;
  for (const set of sets)
    found = found === undefined ? set : shared(found, set);
  return found ?? new Set();
}

function returnedValues(context, fn) {
  if (fn.body.type !== "BlockStatement") return [fn.body];
  const found = [];
  const visit = (node) => {
    if (node.type === "ReturnStatement") found.push(node.argument ?? undefined);
    else if (!functionTypes.has(node.type))
      for (const key of context.sourceCode.visitorKeys[node.type] ?? [])
        for (const child of [node[key]].flat())
          if (typeof child?.type === "string") visit(child);
  };
  visit(fn.body);
  return found;
}

const variableValue = (def) =>
  def?.type === "Variable" && def.node.id === def.name
    ? (def.node.init ?? undefined)
    : undefined;

function defaultValue(def) {
  const pattern = def?.name.parent;
  return def?.type === "Parameter" &&
    pattern?.type === "AssignmentPattern" &&
    pattern.left === def.name
    ? pattern.right
    : undefined;
}

function localFunction(context, callee) {
  if (callee.type !== "Identifier") return undefined;
  const def = scopeEntry(context, callee)?.defs[0];
  if (def?.type === "FunctionName") return def.node;
  const init = variableValue(def);
  return functionTypes.has(init?.type) ? init : undefined;
}

const carriedBy = {
  CallExpression: (node, next, { context }) => {
    if (hardenedHelpers.has(calleeName(node.callee)))
      return new Set(safetyKeys);
    if (isObjectCall(node, "fromEntries")) {
      let found = new Set();
      keptEntries(node.arguments[0], (source) => {
        found = next(source);
        return true;
      });
      return found;
    }
    const fn = localFunction(context, node.callee);
    return fn === undefined
      ? new Set()
      : sharedByAll(returnedValues(context, fn).map(next));
  },
  ObjectExpression: (node, next) => {
    const found = new Set();
    for (const property of node.properties)
      if (property.type === "SpreadElement")
        for (const key of next(property.argument)) found.add(key);
      else if (safetyKeys.includes(keyName(property)))
        found.add(keyName(property));
    return found;
  },
  LogicalExpression: (node, next) => shared(next(node.left), next(node.right)),
  ConditionalExpression: (node, next) =>
    shared(next(node.consequent), next(node.alternate)),
  Identifier: (node, next, { context }) => {
    if (hardeningSets.has(node.name)) return new Set(safetyKeys);
    const def = scopeEntry(context, node)?.defs[0];
    return next(variableValue(def) ?? defaultValue(def));
  },
};

function carried(context, node, depth) {
  if (depth > 8 || node === undefined) return new Set();
  const next = (inner) => carried(context, inner, depth + 1);
  if (typeWrappers.has(node.type)) return next(node.expression);
  const rule = carriedBy[node.type];
  return rule === undefined ? new Set() : rule(node, next, { context });
}

const isUndefined = (node) =>
  node === undefined ||
  (node.type === "Identifier" && node.name === "undefined");

function readableOptions(context, written) {
  if (written === undefined)
    return { type: "ObjectExpression", properties: [] };
  const options = spawnOptions(context, written);
  return options.type === "ObjectExpression" &&
    options.properties.every((property) => property.type === "Property")
    ? options
    : undefined;
}

function optionParts(name, options) {
  if (options === undefined) return { kind: "opaque" };
  const bound = options.properties.find(
    (property) => keyName(property) === boundBy.get(name),
  );
  return {
    kind: "read",
    env: environmentProperty(options)?.value,
    bounded:
      boundedByDefault.has(name) ||
      (bound !== undefined && !isUndefined(bound.value)),
  };
}

function gitSpawnParts(context, node) {
  const [argv, written, env, limit] = node.arguments;
  if (!isGitArgv(argv)) return undefined;
  if (isRunProcess(node.callee))
    return { kind: "read", env, bounded: !isUndefined(limit) };
  return isSpawn(node.callee)
    ? optionParts(calleeName(node.callee), readableOptions(context, written))
    : undefined;
}

export default {
  rules: withRuleDocs({
    "git-spawn-environment": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: {
              helpers: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          inherited: `This git spawn passes no env, so it inherits the caller's GIT_DIR and the other repository location variables. ${repair}`,
          unstripped: `This git spawn's env does not come from the stripped environment helper, so it can carry the caller's GIT_DIR and the other repository location variables. ${repair}`,
        },
      },
      create(context) {
        const helpers = new Set([
          ...defaultHelpers,
          ...(context.options[0]?.helpers ?? []),
        ]);
        return {
          CallExpression(node) {
            const [argv, written] = node.arguments;
            const options = spawnOptions(context, written);
            if (!isSpawn(node.callee) || !isGitArgv(argv)) return;
            const bare = isBunSpawn(node.callee);
            if (options === undefined) {
              if (bare) context.report({ node, messageId: "inherited" });
              return;
            }
            if (options.type !== "ObjectExpression") return;
            const env = environmentProperty(options);
            if (env === undefined) {
              if (bare) context.report({ node, messageId: "inherited" });
            } else if (!judge(context, helpers, env.value, 0))
              context.report({ node: env, messageId: "unstripped" });
          },
        };
      },
    },
    "git-spawn-safety": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          opaque: `This git spawn's options are not an object literal this rule can read, so its environment and bound cannot be checked. ${safetyRepair}`,
          unhardened: `This git spawn's env does not provably set {{missing}}, so git can take optional locks or fetch missing objects lazily. ${safetyRepair}`,
          unbounded: `This git spawn has no bound, so a hung git hangs its caller. ${safetyRepair}`,
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            const parts = gitSpawnParts(context, node);
            if (parts === undefined) return;
            if (parts.kind === "opaque") {
              context.report({ node, messageId: "opaque" });
              return;
            }
            const found = carried(context, parts.env, 0);
            const missing = safetyKeys.filter((key) => !found.has(key));
            if (missing.length > 0)
              context.report({
                node: parts.env ?? node,
                messageId: "unhardened",
                data: { missing: missing.join(" and ") },
              });
            if (!parts.bounded)
              context.report({ node, messageId: "unbounded" });
          },
        };
      },
    },
  }),
};
