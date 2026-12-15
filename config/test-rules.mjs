import { withRuleDocs } from "./rule-docs.mjs";
import { origin } from "./value-origin.mjs";

const testOrigins = new Set(
  ["bun:test", "global"].flatMap((module) =>
    ["test", "it", "describe"].map((name) => `${module}:${name}`),
  ),
);
const skipForms = new Set(["skip", "skipIf", "todo", "todoIf"]);
const conditionalForms = new Set(["skipIf", "todoIf"]);
const skipReason = /\[skip: [^\]]*\S[^\]]*\]$/;

const literalText = (node) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;

const memberName = (node) =>
  node.computed ? literalText(node.property) : node.property.name;

const calledBy = (node) =>
  node?.parent?.type === "CallExpression" && node.parent.callee === node
    ? node.parent
    : undefined;

const titleText = (node) =>
  node?.type === "TemplateLiteral"
    ? node.quasis.at(-1).value.cooked
    : literalText(node);

const testBase = (context, node) => {
  const base = origin(context, node.object);
  return testOrigins.has(`${base?.module}:${base?.name}`) ? base : undefined;
};

const titledCall = (node, form) => {
  const call = calledBy(node);
  return conditionalForms.has(form) ? calledBy(call) : call;
};

const hasReason = (call) => skipReason.test(titleText(call.arguments[0]) ?? "");

const skipCall = (context, node) => {
  const form = memberName(node);
  const base = skipForms.has(form) ? testBase(context, node) : undefined;
  return (
    base && { call: `${base.name}.${form}`, titled: titledCall(node, form) }
  );
};

const skipMember = (call) =>
  call.callee.type === "CallExpression" ? call.callee.callee : call.callee;

const describeSkip = (context, call) => {
  const member = skipMember(call);
  return member.type === "MemberExpression"
    ? skipCall(context, member)
    : undefined;
};

const reasonedDescribe = (context, call) => {
  const found = describeSkip(context, call);
  return (
    found?.titled === call &&
    found.call.startsWith("describe.") &&
    hasReason(call)
  );
};

const insideReasonedDescribe = (context, call) =>
  context.sourceCode
    .getAncestors(call)
    .some(
      (ancestor) =>
        ancestor.type === "CallExpression" &&
        reasonedDescribe(context, ancestor),
    );

const reasonGiven = (context, call) =>
  hasReason(call) || insideReasonedDescribe(context, call);

const unreasonedSkip = (context, node) => {
  const found = skipCall(context, node);
  return found?.titled && !reasonGiven(context, found.titled)
    ? found
    : undefined;
};

export default {
  rules: withRuleDocs({
    "tests-skip-reason": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          reason:
            '{{call}}({{title}}) skips without a reason, so the Test run cannot list why it did not run. Repair: end the title with [skip: <reason>], as in test.skip("reads the socket [skip: needs loopback]"); a reason on a skipped describe covers the tests inside it. Then run bun run lint again.',
        },
      },
      create(context) {
        return {
          MemberExpression(node) {
            const found = unreasonedSkip(context, node);
            if (found === undefined) return;
            const [title] = found.titled.arguments;
            context.report({
              node: found.titled,
              messageId: "reason",
              data: {
                call: found.call,
                title: title ? context.sourceCode.getText(title) : "",
              },
            });
          },
        };
      },
    },
  }),
};
