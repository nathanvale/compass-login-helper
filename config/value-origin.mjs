const typeWrappers = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);
export const bare = (node) =>
  typeWrappers.has(node?.type) ? bare(node.expression) : node;
export const bareParent = (node) => {
  let current = node;
  while (current.parent && typeWrappers.has(current.parent.type))
    current = current.parent;
  return current;
};
const literalKey = (node) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : node?.type === "TemplateLiteral" && node.expressions.length === 0
      ? node.quasis[0]?.value.cooked
      : undefined;
export const propertyName = (node, context, depth = 0) =>
  node.computed
    ? context
      ? knownString(context, node.property, depth)
      : literalKey(node.property)
    : node.property.name;
export const scopeEntry = (context, node) => {
  for (
    let scope = context.sourceCode.getScope(node);
    scope;
    scope = scope.upper
  )
    if (scope.set.has(node.name)) return scope.set.get(node.name);
};
export const importedName = (specifier) =>
  specifier.type === "ImportSpecifier"
    ? (specifier.imported.name ?? specifier.imported.value)
    : undefined;
const globalModules = new Map([
  ["globalThis", { module: "global" }],
  ["Bun", { module: "bun" }],
  ["process", { module: "process" }],
]);
const moduleObject = (context, source) => {
  const value = knownString(context, source);
  return value === undefined
    ? undefined
    : { module: value.replace(/^node:/, "") };
};
const unboundGlobal = (name) =>
  globalModules.get(name) ?? { module: "global", name };
const memberOf = (base, name) => {
  if (base?.module && base.name === undefined) {
    if (base.module === "global") return unboundGlobal(name);
    if (base.module === "fs" && name === "promises")
      return { module: "fs/promises" };
    if (name === "default") return { module: base.module };
    return { module: base.module, name };
  }
  return { name };
};
const patternPropertyKey = (property, context) =>
  property.computed
    ? knownString(context, property.key)
    : property.key.type === "Literal"
      ? typeof property.key.value === "string"
        ? property.key.value
        : undefined
      : property.key.name;
const isOwnedProperty = (parent, node) =>
  parent?.type === "Property" &&
  (parent.value === node || parent.value?.left === node);
const nextPatternParent = (node) => {
  const parent = node.parent;
  if (parent?.type === "ObjectPattern") return parent;
  return parent?.type === "AssignmentPattern" && parent.left === node
    ? parent
    : undefined;
};
const stepPattern = (current, keys, context) => {
  if (!isOwnedProperty(current.parent, current))
    return { next: nextPatternParent(current), failed: false };
  const key = patternPropertyKey(current.parent, context);
  if (key === undefined) return { next: undefined, failed: true };
  keys.push(key);
  return { next: current.parent.parent, failed: false };
};
const patternKeys = (declarator, identifier, context) => {
  const keys = [];
  let current = identifier;
  while (current && current !== declarator) {
    const step = stepPattern(current, keys, context);
    if (step.failed) return undefined;
    current = step.next;
  }
  return keys.length > 0 ? keys.reverse() : undefined;
};
const definitionTracers = {
  ImportBinding: (def) => {
    const source = def.parent.source ?? def.node.moduleReference?.expression;
    if (typeof source?.value !== "string") return undefined;
    const mod = source.value.replace(/^node:/, "");
    const name = importedName(def.node);
    if (mod === "fs" && name === "promises") return { module: "fs/promises" };
    if (name === "default") return { module: mod };
    return { module: mod, name };
  },
  Variable: (def, node, next, context) => {
    const { id, init } = def.node;
    if (id === def.name) return next(init) ?? { name: node.name };
    const keys = patternKeys(def.node, def.name, context);
    if (!keys) return { name: node.name };
    return keys.reduce(memberOf, next(init));
  },
};
const traceIdentifier = (node, next, context) => {
  const def = scopeEntry(context, node)?.defs[0];
  if (!def) return unboundGlobal(node.name);
  return (
    definitionTracers[def.type]?.(def, node, next, context) ?? {
      name: node.name,
    }
  );
};
const tracers = {
  Identifier: traceIdentifier,
  MemberExpression: (node, next, context) => {
    const name = propertyName(node, context);
    return typeof name === "string"
      ? memberOf(next(node.object), name)
      : undefined;
  },
  CallExpression: (node, _next, context) =>
    node.callee.type === "Identifier" &&
    node.callee.name === "require" &&
    !scopeEntry(context, node.callee)?.defs.length
      ? moduleObject(context, node.arguments[0])
      : undefined,
  ImportExpression: (node, _next, context) =>
    moduleObject(context, node.source),
  AwaitExpression: (node, next) => next(node.argument),
  ChainExpression: (node, next) => next(node.expression),
  SequenceExpression: (node, next) => next(node.expressions.at(-1)),
};
export const origin = (context, node, depth = 0) => {
  const inner = bare(node);
  return inner && depth < 8
    ? tracers[inner.type]?.(
        inner,
        (next) => origin(context, next, depth + 1),
        context,
      )
    : undefined;
};
const staticTemplate = (context, node, depth) => {
  const head = node.quasis[0]?.value.cooked;
  if (typeof head !== "string") return undefined;
  let out = head;
  for (let index = 0; index < node.expressions.length; index++) {
    const part = knownString(context, node.expressions[index], depth + 1);
    const tail = node.quasis[index + 1]?.value.cooked;
    if (part === undefined || typeof tail !== "string") return undefined;
    out += part + tail;
  }
  return out;
};
const comma = { type: "Literal", value: "," };
const foldAll = (context, nodes, depth) => {
  const parts = nodes.map((node) => knownString(context, node, depth));
  return parts.includes(undefined) ? undefined : parts;
};
const staticFolders = {
  Literal: (_context, node) =>
    typeof node.value === "string" ? node.value : undefined,
  TemplateLiteral: staticTemplate,
  BinaryExpression: (context, node, depth) => {
    if (node.operator !== "+") return undefined;
    const left = knownString(context, node.left, depth + 1);
    const right = knownString(context, node.right, depth + 1);
    return left !== undefined && right !== undefined ? left + right : undefined;
  },
  CallExpression: (context, { callee, arguments: args }, depth) => {
    if (
      callee.type !== "MemberExpression" ||
      callee.object.type !== "ArrayExpression" ||
      propertyName(callee, context, depth + 1) !== "join"
    )
      return undefined;
    const parts = foldAll(
      context,
      [...args, comma, ...callee.object.elements],
      depth + 1,
    );
    return parts?.slice(args.length + 1).join(parts[0]);
  },
  Identifier: (context, node, depth) => {
    const def = scopeEntry(context, node)?.defs[0];
    return def?.type === "Variable" &&
      def.parent?.kind === "const" &&
      def.node.id === def.name
      ? knownString(context, def.node.init, depth + 1)
      : undefined;
  },
};
export const knownString = (context, node, depth = 0) => {
  const inner = bare(node);
  return inner && depth < 8
    ? staticFolders[inner.type]?.(context, inner, depth)
    : undefined;
};
