const typeWrappers = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression",
]);
const exitFields = new Set(["exitCode", "code"]);
const runTextFields = new Set([
  "stderr",
  "stdout",
  "output",
  "text",
  "message",
]);
const comparisons = new Set([
  "==",
  "===",
  "!=",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "instanceof",
  "in",
]);
const valueMatchers = new Set(["toBe", "toEqual", "toStrictEqual"]);
const truthMatchers = new Set([
  "toBeTrue",
  "toBeFalse",
  "toBeTruthy",
  "toBeFalsy",
]);
const settlers = new Set(["resolves", "rejects"]);

const bare = (node) =>
  typeWrappers.has(node?.type) ? bare(node.expression) : node;
const outer = (node) =>
  typeWrappers.has(node.parent?.type) ? outer(node.parent) : node;
const keyOf = (property) =>
  typeof property.value === "string"
    ? property.value
    : property.type === "TemplateLiteral" && property.expressions.length === 0
      ? property.quasis[0].value.cooked
      : undefined;
const nameOf = (member) =>
  member.computed ? keyOf(member.property) : member.property.name;
const isExpect = (node) =>
  node?.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === "expect";
const memberAbove = (node) => {
  const inner = outer(node);
  const parent = inner.parent;
  return parent?.type === "MemberExpression" && parent.object === inner
    ? parent
    : undefined;
};
const isConstantText = (node) =>
  (node.type === "Literal" && typeof node.value === "string") ||
  (node.type === "TemplateLiteral" && node.expressions.length === 0);
const isNothing = (node) =>
  (node.type === "Identifier" && node.name === "undefined") ||
  (node.type === "UnaryExpression" && node.operator === "void");
const collapses = (node) =>
  node?.type === "LogicalExpression" ||
  (node?.type === "BinaryExpression" && comparisons.has(node.operator));
const isBoolean = (node) =>
  node?.type === "Literal" && typeof node.value === "boolean";

function matcherCall(expectCall) {
  let member = memberAbove(expectCall);
  if (member && nameOf(member) === "not") member = memberAbove(member);
  if (!member) return undefined;
  const call = outer(member).parent;
  return call?.type === "CallExpression" && call.callee === outer(member)
    ? { name: nameOf(member), args: call.arguments }
    : undefined;
}

function collapsedMatcher(expectCall) {
  const matcher = matcherCall(expectCall);
  if (!matcher) return undefined;
  const [expected] = matcher.args.map(bare);
  if (valueMatchers.has(matcher.name) && isBoolean(expected))
    return `${matcher.name}(${String(expected.value)})`;
  return truthMatchers.has(matcher.name) && matcher.args.length === 0
    ? `${matcher.name}()`
    : undefined;
}

function chainEnd(node) {
  let current = outer(node);
  for (;;) {
    const parent = current.parent;
    const continues =
      (parent?.type === "MemberExpression" && parent.object === current) ||
      (parent?.type === "CallExpression" && parent.callee === current);
    if (!continues) return current;
    current = outer(parent);
  }
}

const isPromiseAll = (call) =>
  call?.type === "CallExpression" &&
  call.callee.type === "MemberExpression" &&
  bare(call.callee.object)?.type === "Identifier" &&
  bare(call.callee.object).name === "Promise" &&
  nameOf(call.callee) === "all";

const settledBy = {
  AwaitExpression: () => true,
  ReturnStatement: () => true,
  ArrowFunctionExpression: (parent, inner) => parent.body === inner,
  ArrayExpression: (parent) => settledList(outer(parent)),
};

function settled(node) {
  const inner = outer(node);
  return settledBy[inner.parent?.type]?.(inner.parent, inner) === true;
}

function settledList(list) {
  const call = list.parent;
  return isPromiseAll(call) && call.arguments[0] === list && settled(call);
}

function variableOf(scope, name) {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (variable) return variable;
  }
  return undefined;
}

const patternKey = (property) =>
  property.computed
    ? keyOf(property.key)
    : (property.key.name ?? keyOf(property.key));

function destructuredExit(identifier) {
  const target =
    identifier.parent?.type === "AssignmentPattern" &&
    identifier.parent.left === identifier
      ? identifier.parent
      : identifier;
  const property = target.parent;
  return (
    property?.type === "Property" &&
    property.value === target &&
    property.parent?.type === "ObjectPattern" &&
    exitFields.has(patternKey(property))
  );
}

function holdsExitCode(context, identifier) {
  if (identifier.name === "exitCode") return true;
  const scope = context.sourceCode.getScope(identifier);
  const variable = variableOf(scope, identifier.name);
  return variable?.defs.some(({ name }) => destructuredExit(name)) === true;
}

function calleeName(call) {
  const callee = bare(call.callee);
  if (callee.type === "Identifier") return callee.name;
  return callee.type === "MemberExpression" ? nameOf(callee) : undefined;
}

const readsExitCode = (call) => /exitcode/i.test(calleeName(call) ?? "");

function objectHoldsExitCode(object) {
  const keys = object.properties
    .filter((property) => property.type === "Property")
    .map(patternKey);
  return (
    keys.some((key) => exitFields.has(key)) &&
    !keys.some((key) => runTextFields.has(key))
  );
}

const subjectHolds = {
  Identifier: (context, field) => holdsExitCode(context, field),
  MemberExpression: (_, field) => exitFields.has(nameOf(field)),
  CallExpression: (_, field) => readsExitCode(field),
  ObjectExpression: (_, field) => objectHoldsExitCode(field),
};

const exitSubject = (context, node) => {
  const field = isExpect(node) ? bare(node.arguments[0]) : undefined;
  return subjectHolds[field?.type]?.(context, field) === true
    ? node.arguments[0]
    : undefined;
};

const messageGap = (message) => {
  const given = message && bare(message);
  if (given === undefined || isNothing(given)) return "bare";
  return isConstantText(given) ? "constant" : undefined;
};

const repairText =
  "Repair: pass the run's own error text as the message, as in expect(run.exitCode, `${run.stderr}${run.stdout}`).toBe(0). An object literal that also holds a stderr, stdout, output, text or message key needs no message.";

export const expectRules = {
  "require-exit-code-message": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        bare: `expect({{subject}}) with no message prints only the two codes, never why the run failed. ${repairText}`,
        constant: `expect({{subject}}, {{message}}) passes a constant message, which says nothing about this run. ${repairText}`,
      },
    },
    create(context) {
      const text = (node) => context.sourceCode.getText(node);
      return {
        CallExpression(node) {
          const subject = exitSubject(context, node);
          const gap = subject && messageGap(node.arguments[1]);
          if (gap)
            context.report({
              node,
              messageId: gap,
              data: {
                subject: text(subject),
                message: gap === "constant" ? text(node.arguments[1]) : "",
              },
            });
        },
      };
    },
  },
  "no-collapsed-boolean-expect": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        collapsed:
          "expect({{subject}}).{{matcher}} collapses both sides into one boolean, so a failure prints only true or false. Repair: assert each side (expect(a).toBe(b)), or assert the whole value (expect(list).toContain(item)).",
      },
    },
    create(context) {
      return {
        CallExpression(node) {
          if (!isExpect(node) || !collapses(bare(node.arguments[0]))) return;
          const matcher = collapsedMatcher(node);
          if (matcher)
            context.report({
              node,
              messageId: "collapsed",
              data: {
                subject: context.sourceCode.getText(node.arguments[0]),
                matcher,
              },
            });
        },
      };
    },
  },
  "require-awaited-async-expect": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        floating:
          "expect(...).{{settler}} is neither awaited nor returned, so the test ends before the promise settles and passes whatever it holds. Repair: await it (await expect(work).{{settler}}...), return it, or await one Promise.all([...]) over a list of them.",
      },
    },
    create(context) {
      return {
        MemberExpression(node) {
          const settler = nameOf(node);
          if (!settlers.has(settler) || !isExpect(bare(node.object))) return;
          if (!settled(chainEnd(node)))
            context.report({
              node: node.property,
              messageId: "floating",
              data: { settler },
            });
        },
      };
    },
  },
};
