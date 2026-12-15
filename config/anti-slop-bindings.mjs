export const isReassigned = (variable) =>
  variable.references.some(
    (reference) => reference.isWrite() && !reference.init,
  );

export function resolveVariable(sourceCode, identifier) {
  for (
    let scope = sourceCode.getScope(identifier);
    scope;
    scope = scope.upper
  ) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
  }
  return null;
}

export function importedName(node) {
  if (node.type !== "ImportSpecifier") return null;
  return node.imported.type === "Identifier"
    ? node.imported.name
    : node.imported.value;
}

export function fixedPropertyName(member) {
  const { property } = member;
  if (!member.computed)
    return property.type === "Identifier" ? property.name : null;
  if (property.type === "Literal" && typeof property.value === "string")
    return property.value;
  return property.type === "TemplateLiteral" &&
    property.expressions.length === 0
    ? property.quasis[0].value.cooked
    : null;
}

function importsFromBunTest(sourceCode, identifier, name) {
  if (identifier.type !== "Identifier") return false;
  return (resolveVariable(sourceCode, identifier)?.defs ?? []).some(
    (definition) =>
      definition.type === "ImportBinding" &&
      definition.parent?.source?.value === "bun:test" &&
      importedName(definition.node) === name,
  );
}

export function replacesBunModule(sourceCode, callee) {
  if (fixedPropertyName(callee) !== "module") return false;
  const holder = callee.object;
  if (holder.type !== "MemberExpression")
    return importsFromBunTest(sourceCode, holder, "mock");
  return (
    fixedPropertyName(holder) === "mock" &&
    importsFromBunTest(sourceCode, holder.object, null)
  );
}
