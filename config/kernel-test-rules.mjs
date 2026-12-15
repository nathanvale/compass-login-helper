import { posix } from "node:path";
import { markerBlockKind } from "./comment-markers.mjs";
import { platformForms } from "./platform-rules.mjs";
import { withRuleDocs } from "./rule-docs.mjs";
import { bare, origin, propertyName, knownString } from "./value-origin.mjs";

const plainMarkers = ["Platform", "Interface"];
const safetyMarker = "SAFETY";
const commentMarker = new RegExp(`^(?:${plainMarkers.join("|")}):`);
const safetyJustification = new RegExp(`^${safetyMarker}:\\s*\\S`);
const acceptedDecision = /accepted decisions?\b/i;
const decisionId = String.raw`\b[A-Z][A-Z0-9]*-?\d+[a-z]?\b`;
const rulingDate = String.raw`\b\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}\b`;
const decisionCitation = new RegExp(
  String.raw`[Aa]ccepted\s+decisions?\s+(?:${decisionId}|\([^)]*?(?:${decisionId}|${rulingDate}|\bquestion\s+\d+\b))`,
);
const directiveReasonProblem =
  "Without its exact form, its own line and a reason in words, nobody can tell whether this directive holds.";
const directiveReasonRepair = (allowBiomeLint) =>
  `give the reason after the directive, alone on its line (fallow-ignore-next-line kind -- reason, @ts-expect-error reason, ${
    allowBiomeLint
      ? "biome-ignore format: reason, biome-ignore lint/...: reason"
      : "biome-ignore format: reason; Biome's linter is off here, so delete biome-ignore lint"
  }) or fix what it suppresses and `;
const refusals = {
  comment: {
    problem: "A comment reads as permission, and the next agent builds on it.",
    repair: "",
  },
  eslint: {
    problem:
      "ESLint inline configuration is off here, so this changes nothing.",
    repair:
      "delete it and fix what ESLint reports; for anything else it says, ",
  },
  platform: {
    problem:
      "This Platform: comment names no platform or tool to check it against.",
    repair:
      "name the platform or tool the fact belongs to (for example Bun, git, macOS, Linux, POSIX, TypeScript or a JavaScript built-in such as Map); if the fact is about this repository's own code, ",
  },
  decision: {
    problem: "This comment names an accepted decision but cites none.",
    repair:
      "cite the decision by its id or ruling date right after the words (accepted decision N4a, or Accepted decision (repository owner, 19 November 2026, 12:08 AEDT), or Accepted decision (Command Contract 3 question 4)); if no ruling exists, ",
  },
};
const castOwners = new Set([
  "ExpressionStatement",
  "PropertyDefinition",
  "ReturnStatement",
  "ThrowStatement",
  "VariableDeclaration",
]);
const testFolderOwner = "/tests/support/test-folder.ts";
const bunSpawns = new Set(["spawn", "spawnSync"]);
const childProcessSpawns = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);
const folderCalls = new Set(["tmpdir", "mkdtemp", "mkdtempSync"]);
const linkOrCopyCalls = new Set([
  "symlink",
  "symlinkSync",
  "link",
  "linkSync",
  "copyFile",
  "copyFileSync",
]);
const systemBinaryPath = /^\/(?:usr\/(?:local\/)?)?s?bin\/.+/;
const timerPromises = new Set(["node:timers/promises", "timers/promises"]);
const bunSleeps = new Set(["sleep", "sleepSync"]);
const isUndefined = (node) =>
  (node.type === "Identifier" && node.name === "undefined") ||
  (node.type === "UnaryExpression" && node.operator === "void");
const isFunction = (node) =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionExpression";
const onlyCall = ({ body }) => {
  const expression =
    body.type === "BlockStatement"
      ? body.body.length === 1 && body.body[0].expression
      : body;
  return expression?.type === "CallExpression" ? expression : undefined;
};
const isTimer = (traced, name) =>
  traced?.name === name &&
  (traced.module === "global" || traced.module === "timers");
const executorResolve = (context, node) =>
  context.sourceCode
    .getAncestors(node)
    .findLast(
      (ancestor) =>
        isFunction(ancestor) &&
        ancestor.parent.type === "NewExpression" &&
        ancestor.parent.callee.name === "Promise" &&
        ancestor.parent.arguments[0] === ancestor,
    )?.params[0]?.name;
const noValue = (values) =>
  values.length === 0 || (values.length === 1 && isUndefined(bare(values[0])));
const resolves = ([wrapped, , ...values], resolve) => {
  const callback = bare(wrapped);
  if (callback?.type === "Identifier")
    return callback.name === resolve && noValue(values);
  const call = isFunction(callback) ? onlyCall(callback) : undefined;
  return call?.callee.name === resolve && noValue(call.arguments);
};
const delays = (context, node) => {
  const resolve = executorResolve(context, node);
  return resolve !== undefined && resolves(node.arguments, resolve);
};
const namesNothing = (wrapped) => {
  const node = bare(wrapped);
  return (
    isUndefined(node) ||
    (node.type === "Literal" && node.value === "") ||
    (node.type === "TemplateLiteral" &&
      node.expressions.length === 0 &&
      node.quasis[0].value.cooked === "") ||
    (node.regex !== undefined &&
      new RegExp(node.regex.pattern, node.regex.flags).test("\0"))
  );
};

function commentBlocks(source) {
  const blocks = [];
  for (const comment of source.getAllComments()) {
    const block = blocks.at(-1);
    const last = block?.at(-1);
    if (
      last?.type === "Line" &&
      comment.type === "Line" &&
      comment.loc.start.line === last.loc.end.line + 1
    )
      block.push(comment);
    else blocks.push([comment]);
  }
  return blocks;
}

function isConstAssertion(node) {
  return (
    node.typeAnnotation.type === "TSTypeReference" &&
    node.typeAnnotation.typeName.type === "Identifier" &&
    node.typeAnnotation.typeName.name === "const"
  );
}

function commentAbove(source, node) {
  const comment = source.getCommentsBefore(node).at(-1);
  return comment?.loc.end.line === node.loc.start.line - 1
    ? comment
    : undefined;
}

function castPlacements(source, assertion) {
  const placements = [];
  let node = assertion;
  while (node.parent) {
    placements.push(commentAbove(source, node));
    if (castOwners.has(node.type)) {
      if (
        node.parent.type === "ExportNamedDeclaration" &&
        node.parent.declaration === node
      )
        placements.push(commentAbove(source, node.parent));
      break;
    }
    if (node.parent.type === "Program") break;
    node = node.parent;
  }
  return placements;
}

function opensAbove(source, block, placed) {
  const { start } = block[0].loc;
  return (
    source.lines[start.line - 1].slice(0, start.column).trim() === "" &&
    placed.has(block.at(-1))
  );
}

function namesPlatform(text) {
  return platformForms.some((form) => form.test(text));
}

function labelRefusal(source, block, placed) {
  const lines = block.map((comment) => comment.value.trim());
  const [first = ""] = lines;
  const text = lines.join(" ");
  const platform = first.startsWith("Platform:");
  if (commentMarker.test(first) && (!platform || namesPlatform(text)))
    return undefined;
  if (
    decisionCitation.test(text) ||
    (safetyJustification.test(first) && opensAbove(source, block, placed))
  )
    return undefined;
  if (platform) return refusals.platform;
  return acceptedDecision.test(text) ? refusals.decision : refusals.comment;
}

function normalizeFilePath(filePath) {
  return posix.normalize(filePath.replaceAll("\\", "/"));
}

function refusalOf(source, block, placed, options) {
  const kind = markerBlockKind(block, source, options);
  if (kind === "admitted") return undefined;
  if (kind === "eslint") return refusals.eslint;
  if (kind === "reason") {
    return {
      problem: directiveReasonProblem,
      repair: directiveReasonRepair(options.allowBiomeLint),
    };
  }
  return labelRefusal(source, block, placed);
}

export default {
  rules: withRuleDocs({
    "no-comments": {
      meta: {
        type: "problem",
        schema: {
          type: "array",
          items: [
            {
              type: "object",
              properties: {
                allowBiomeLint: { type: "boolean" },
                allowEslintDirectives: { type: "boolean" },
              },
              additionalProperties: false,
            },
          ],
          minItems: 0,
          maxItems: 1,
        },
        messages: {
          comment:
            "{{problem}} A comment stays only when it opens with Platform: and names the platform or tool it is about, opens with Interface: (a public contract the types cannot state), cites an accepted decision by its id or ruling date, is a TypeScript, Biome format or Fallow directive alone on its line with a reason in words, or opens with SAFETY: and a justification on its own lines directly above the statement that holds a type cast (as T, not as const). Repair: {{repair}}say this in code (a clearer name, a type, a test title, or a lint rule whose message states the constraint), then delete the comment.",
        },
      },
      create(context) {
        const source = context.sourceCode;
        const options = {
          allowBiomeLint: context.options[0]?.allowBiomeLint ?? false,
          allowEslintDirectives:
            context.options[0]?.allowEslintDirectives ?? false,
        };
        const placed = new Set();
        const collect = (node) => {
          if (!isConstAssertion(node))
            for (const comment of castPlacements(source, node))
              placed.add(comment);
        };
        return {
          TSAsExpression: collect,
          TSTypeAssertion: collect,
          "Program:exit"() {
            for (const block of commentBlocks(source)) {
              const refusal = refusalOf(source, block, placed, options);
              if (!refusal) continue;
              context.report({
                loc: {
                  start: block[0].loc.start,
                  end: block.at(-1).loc.end,
                },
                messageId: "comment",
                data: refusal,
              });
            }
          },
        };
      },
    },
    "require-to-throw-message": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          bare: 'A bare {{name}}() passes whatever is thrown. Repair: pass the message or the cause that the test\'s name gives, as in .toThrow("Duplicate command identity.").',
          empty:
            '{{name}}({{argument}}) names no message, so it passes whatever is thrown. Repair: pass the message or the cause that the test\'s name gives, as in .toThrow("Duplicate command identity.").',
        },
      },
      create(context) {
        return {
          "CallExpression > MemberExpression.callee"(node) {
            const name = propertyName(node);
            if (
              !/^toThrow(?:Error)?$/.test(name) ||
              (node.object.type === "MemberExpression" &&
                propertyName(node.object) === "not")
            )
              return;
            const [argument] = node.parent.arguments;
            if (argument && !namesNothing(argument)) return;
            context.report({
              node: node.property,
              messageId: argument ? "empty" : "bare",
              data: {
                name,
                argument: argument && context.sourceCode.getText(argument),
              },
            });
          },
        };
      },
    },
    "tests-use-test-folder": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          folder:
            "{{name}}() ignores STATE_TEST_DIR, so a run on a chosen filesystem misses this folder. Repair: make the test folder with testFolder(prefix) from tests/support/test-folder.ts.",
        },
      },
      create(context) {
        if (context.filename.replaceAll("\\", "/").endsWith(testFolderOwner))
          return {};
        return {
          CallExpression({ callee }) {
            const name = origin(context, callee)?.name;
            if (folderCalls.has(name))
              context.report({
                node:
                  callee.type === "MemberExpression" ? callee.property : callee,
                messageId: "folder",
                data: { name },
              });
          },
        };
      },
    },
    "tests-no-sleep": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          sleep:
            "{{what}} waits on wall time, so the test passes on a fast machine and fails on a loaded one. Repair: wait on the event the test is about (a ready file, a ledger line, a barrier or the process exit). To bound a wait, use boundedWait from tests/support/bounded-wait.ts.",
        },
      },
      create(context) {
        const report = (node, what) =>
          context.report({ node, messageId: "sleep", data: { what } });
        return {
          "MemberExpression, CallExpression > Identifier.callee"(node) {
            const traced = origin(context, node);
            if (traced?.module === "bun" && bunSleeps.has(traced.name))
              report(node, `Bun.${traced.name}`);
          },
          "ImportSpecifier[imported.name='setTimeout']"(node) {
            if (timerPromises.has(node.parent.source.value))
              report(node, "The node:timers/promises setTimeout");
          },
          "ImportDefaultSpecifier, ImportNamespaceSpecifier"(node) {
            if (timerPromises.has(node.parent.source.value))
              report(node, "The node:timers/promises module");
          },
          "ImportExpression, CallExpression[callee.name='require']"(node) {
            if (origin(context, node)?.module === "timers/promises")
              report(node, "The node:timers/promises module");
          },
          CallExpression(node) {
            if (
              isTimer(origin(context, node.callee), "setTimeout") &&
              delays(context, node)
            )
              report(node, "A promise that setTimeout only resolves");
          },
        };
      },
    },
    "tests-use-bounded-runner": {
      meta: {
        type: "problem",
        schema: {
          type: "array",
          items: [
            {
              type: "object",
              properties: {
                owners: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "string",
                    minLength: 1,
                    pattern: "[^\\s./\\\\]",
                  },
                },
              },
              required: ["owners"],
              additionalProperties: false,
            },
          ],
          minItems: 1,
          maxItems: 1,
        },
        messages: {
          unbounded:
            "{{what}} starts a child process outside a bounded runner, so a hung child can stall the suite or outlive teardown. Repair: run children through spawnBounded from tests/support/process.ts or startChild from scripts/process-runner.ts.",
        },
      },
      create(context) {
        const owners = context.options[0].owners.map((owner) =>
          normalizeFilePath(`/${owner}`),
        );
        const normalized = normalizeFilePath(`/${context.filename}`);
        if (owners.some((owner) => normalized.endsWith(owner))) return {};
        return {
          CallExpression({ callee }) {
            const traced = origin(context, callee);
            const what =
              traced?.module === "bun" && bunSpawns.has(traced.name)
                ? `Bun.${traced.name}()`
                : traced?.module === "child_process" &&
                    childProcessSpawns.has(traced.name)
                  ? `child_process.${traced.name}()`
                  : undefined;
            if (what !== undefined)
              context.report({
                node:
                  callee.type === "MemberExpression" ? callee.property : callee,
                messageId: "unbounded",
                data: { what },
              });
          },
        };
      },
    },
    "tests-stub-tools": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          systemBinary:
            "{{what}} links or copies system binary {{target}} as a fake tool, whose behaviour depends on how the host binary reads argv[0]. Repair: write an executable #!/bin/sh stub script with writeFileSync(..., { mode: 0o755 }) instead.",
        },
      },
      create(context) {
        return {
          CallExpression({ callee, arguments: args }) {
            const traced = origin(context, callee);
            if (
              (traced?.module !== "fs" && traced?.module !== "fs/promises") ||
              !linkOrCopyCalls.has(traced.name)
            )
              return;
            const target = knownString(context, args[0]);
            if (
              target === undefined ||
              !systemBinaryPath.test(posix.normalize(target))
            )
              return;
            context.report({
              node: args[0],
              messageId: "systemBinary",
              data: {
                what: `${traced.module}.${traced.name}()`,
                target: JSON.stringify(target),
              },
            });
          },
        };
      },
    },
  }),
};
