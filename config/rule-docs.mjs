const ruleDocsBase =
  "https://github.com/nathanvale/agent-repo-template/blob/main/config/rule-docs/";

export function ruleDocsUrl(name) {
  return `${ruleDocsBase}${name}.md`;
}

export function withRuleDocs(rules) {
  return Object.fromEntries(
    Object.entries(rules).map(([name, rule]) => [
      name,
      {
        ...rule,
        meta: {
          ...rule.meta,
          docs: { ...rule.meta?.docs, url: ruleDocsUrl(name) },
        },
      },
    ]),
  );
}
