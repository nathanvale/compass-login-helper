import { relative } from "node:path";

const fallbackDocsUrl = "https://eslint.org/docs/latest/rules/";

const findingLine = (cwd, rulesMeta, filePath, message) => {
  const where = `${relative(cwd, filePath) || filePath}:${message.line ?? 0}`;
  const rule = message.ruleId ?? "parse-error";
  const url =
    (message.ruleId === null
      ? undefined
      : rulesMeta[message.ruleId]?.docs?.url) ?? fallbackDocsUrl;
  const text = message.message.replace(/\s+/g, " ").trim();
  return `${where} ${rule} ${text} (${url})`;
};

export default function agentLintFormat(results, context) {
  const cwd = context?.cwd ?? process.cwd();
  const rulesMeta = context?.rulesMeta ?? {};
  const lines = results.flatMap((result) =>
    result.messages.map((message) =>
      findingLine(cwd, rulesMeta, result.filePath, message),
    ),
  );
  return lines.join("\n");
}
