import { withRuleDocs } from "./rule-docs.mjs";

const importedSinks = [
  { name: "runEntry", from: /(?:^|\/)refusal-entry(?:\.ts)?$/ },
  { name: "runProcess", from: /^agent-cli-kernel$/ },
];

const frontDoorSink = { name: "runFrontDoor", file: /(?:^|\/)src\/cli\.ts$/ };

export const signalEntries = [
  {
    path: "scripts/skip-branch-gates.ts",
    reason:
      "Its exit 1 is a signal that tells bun run check to run the branch gates, not a refusal, so it prints nothing on that path.",
  },
];

const isImportMetaMain = (node) =>
  node?.type === "MemberExpression" &&
  node.object.type === "MetaProperty" &&
  node.object.meta.name === "import" &&
  node.property.type === "Identifier" &&
  node.property.name === "main";

const innerCallee = (call) => {
  let callee = call.callee;
  while (callee.type === "CallExpression") callee = callee.callee;
  return callee;
};

const isImportedSink = (binding, name) =>
  binding !== undefined &&
  importedSinks.some(
    (sink) => sink.name === name && sink.from.test(binding.source),
  );

const dynamicImportSource = (node) => {
  const expression = node.type === "AwaitExpression" ? node.argument : node;
  return expression.type === "ImportExpression" &&
    expression.source.type === "Literal" &&
    typeof expression.source.value === "string"
    ? expression.source.value
    : undefined;
};

const memberObjectSource = (object, imports) => {
  const dynamic = dynamicImportSource(object);
  if (dynamic !== undefined) return dynamic;
  if (object.type !== "Identifier") return undefined;
  const binding = imports.get(object.name);
  return binding?.imported === "*" ? binding.source : undefined;
};

const memberSink = (callee, imports) => {
  if (callee.computed) return false;
  const source = memberObjectSource(callee.object, imports);
  return (
    source !== undefined && isImportedSink({ source }, callee.property.name)
  );
};

const sinkOf = (callee, imports) => {
  if (callee.type === "Identifier") {
    const binding = imports.get(callee.name);
    return isImportedSink(binding, binding?.imported);
  }
  return callee.type === "MemberExpression" && memberSink(callee, imports);
};

const isFrontDoor = (callee, frontDoorDeclared) =>
  frontDoorDeclared &&
  callee.type === "Identifier" &&
  callee.name === frontDoorSink.name;

const onlyStatement = (statement) =>
  statement.type === "BlockStatement"
    ? statement.body.length === 1
      ? statement.body[0]
      : undefined
    : statement;

const awaited = (expression) =>
  expression.type === "AwaitExpression" ? expression.argument : expression;

const endsInRefusalEntry = (node, imports, frontDoorDeclared) => {
  if (node.alternate !== null) return false;
  const statement = onlyStatement(node.consequent);
  if (statement?.type !== "ExpressionStatement") return false;
  const expression = awaited(statement.expression);
  if (expression.type !== "CallExpression") return false;
  const callee = innerCallee(expression);
  return sinkOf(callee, imports) || isFrontDoor(callee, frontDoorDeclared);
};

const importedName = (specifier) => {
  if (specifier.type === "ImportNamespaceSpecifier") return "*";
  if (specifier.type === "ImportDefaultSpecifier") return "default";
  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : specifier.imported.value;
};

const importsOf = (program) =>
  new Map(
    program.body
      .filter((statement) => statement.type === "ImportDeclaration")
      .flatMap((declaration) =>
        declaration.specifiers.map((specifier) => [
          specifier.local.name,
          {
            imported: importedName(specifier),
            source: declaration.source.value,
          },
        ]),
      ),
  );

const declaresFrontDoor = (program, filename) =>
  frontDoorSink.file.test(filename.replaceAll("\\", "/")) &&
  program.body.some((statement) => {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    return (
      declaration?.type === "FunctionDeclaration" &&
      declaration.id?.name === frontDoorSink.name
    );
  });

const workspacePackageSource = /(?:^|\/)(packages\/[^/]+\/src)\//;

const sinkFor = (filename) => {
  const folder = workspacePackageSource.exec(
    filename.replaceAll("\\", "/"),
  )?.[1];
  return folder === undefined
    ? "scripts/refusal-entry.ts"
    : `${folder}/refusal-entry.ts (copy scripts/refusal-entry.ts there if the package has none)`;
};

const entryNamesRepair = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      raw: "This entry point lets a thrown error leave with no Repair: its import.meta.main block is not one call to runEntry imported from a refusal-entry.ts, to runProcess imported from agent-cli-kernel, or to the runFrontDoor that src/cli.ts declares. Repair: make the block one call, await runEntry({ check, repair }, main), with runEntry imported from {{sink}}, so every thrown error prints its cause and a Repair.",
    },
  },
  create(context) {
    let imports = new Map();
    let frontDoorDeclared = false;
    return {
      Program(program) {
        imports = importsOf(program);
        frontDoorDeclared = declaresFrontDoor(program, context.filename);
      },
      IfStatement(node) {
        if (
          isImportMetaMain(node.test) &&
          !endsInRefusalEntry(node, imports, frontDoorDeclared)
        )
          context.report({
            node: node.test,
            messageId: "raw",
            data: { sink: sinkFor(context.filename) },
          });
      },
    };
  },
};

export default {
  rules: withRuleDocs({ "entry-names-repair": entryNamesRepair }),
};
