import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { type EntryRefusal, refusalOf, runEntry } from "../refusal-entry.ts";

export interface ExpectMessageRewrite {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface ExpectMessageLeftover {
  readonly file: string;
  readonly line: number;
  readonly reason: string;
}

export interface ExpectMessagePlan {
  readonly rewritten: readonly ExpectMessageRewrite[];
  readonly leftovers: readonly ExpectMessageLeftover[];
  readonly texts: ReadonlyMap<string, string>;
}

const exitFields = new Set(["exitCode", "code"]);
const skippedFolders = new Set(["node_modules", "dist", "coverage"]);
const textBuffers = new Set(["Buffer"]);

type Choice =
  | { readonly kind: "message"; readonly message: string }
  | { readonly kind: "leftover"; readonly reason: string };

const leftover = (reason: string): Choice => ({ kind: "leftover", reason });
const message = (text: string): Choice => ({ kind: "message", message: text });

function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
    ? unwrap(node.expression)
    : node;
}

function fieldName(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression)
    ? node.argumentExpression.text
    : undefined;
}

function isPlainPath(node: ts.Expression): boolean {
  if (ts.isIdentifier(node) || node.kind === ts.SyntaxKind.ThisKeyword)
    return true;
  if (ts.isPropertyAccessExpression(node) || ts.isNonNullExpression(node))
    return isPlainPath(node.expression);
  if (ts.isParenthesizedExpression(node)) return isPlainPath(node.expression);
  return (
    ts.isElementAccessExpression(node) &&
    ts.isLiteralExpression(node.argumentExpression) &&
    isPlainPath(node.expression)
  );
}

function isConstantMessage(node: ts.Expression): boolean {
  const inner = unwrap(node);
  return (
    ts.isStringLiteral(inner) ||
    ts.isNoSubstitutionTemplateLiteral(inner) ||
    (ts.isIdentifier(inner) && inner.text === "undefined") ||
    ts.isVoidExpression(inner)
  );
}

function isText(type: ts.Type): boolean {
  const parts = type.isUnion() ? type.types : [type];
  return parts.every((part) => (part.flags & ts.TypeFlags.StringLike) !== 0);
}

function isTextBuffer(type: ts.Type): boolean {
  const name = type.getSymbol()?.getName();
  return name !== undefined && textBuffers.has(name);
}

function streamRead(
  checker: ts.TypeChecker,
  owner: ts.Type,
  subject: ts.Expression,
  path: string,
  stream: "stderr" | "stdout",
): Choice | undefined {
  const symbol = checker.getPropertyOfType(owner, stream);
  if (symbol === undefined) return undefined;
  const type = checker.getTypeOfSymbolAtLocation(symbol, subject);
  const present = checker.getNonNullableType(type);
  const nullable = path.endsWith("?.") || present !== type;
  if (isText(present)) return message(`${path}${stream}`);
  if (isTextBuffer(present))
    return message(`${path}${stream}${nullable ? "?." : "."}toString()`);
  return leftover(`${stream} is ${checker.typeToString(present)}, not text`);
}

interface Reads {
  readonly owner: ts.Type;
  readonly path: string;
  readonly stderr: Choice | undefined;
  readonly stdout: Choice | undefined;
}

function readsOf(
  checker: ts.TypeChecker,
  subject: ts.Expression,
  optional: boolean,
): Reads {
  const owner = checker.getNonNullableType(checker.getTypeAtLocation(subject));
  const path = `${subject.getText()}${optional ? "?." : "."}`;
  return {
    owner,
    path,
    stderr: streamRead(checker, owner, subject, path, "stderr"),
    stdout: streamRead(checker, owner, subject, path, "stdout"),
  };
}

function chooseMessage(
  checker: ts.TypeChecker,
  subject: ts.Expression,
  { owner, path, stderr, stdout }: Reads,
): Choice {
  if (stderr?.kind === "message" && stdout?.kind === "message")
    return message(`\`\${${stderr.message}}\${${stdout.message}}\``);
  if (stderr !== undefined) return stderr;
  const errorText = checker.getPropertyOfType(owner, "message");
  if (
    errorText !== undefined &&
    isText(checker.getTypeOfSymbolAtLocation(errorText, subject))
  )
    return message(`${path}message`);
  return leftover(
    `${checker.typeToString(owner)} has no stderr or message text`,
  );
}

const singleReads = ({ stderr, stdout }: Reads): string[] =>
  [stderr, stdout].flatMap((read) =>
    read?.kind === "message" ? [read.message] : [],
  );

const oneLine = (text: string) => text.replace(/\s+/g, " ");

function isExpectCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "expect"
  );
}

interface Found {
  readonly start: number;
  readonly end: number;
  readonly prefix: string;
  readonly line: number;
  readonly choice: Choice;
}

function examine(
  checker: ts.TypeChecker,
  call: ts.CallExpression,
): Found | undefined {
  const [first, second] = call.arguments;
  if (first === undefined) return undefined;
  const field = unwrap(first);
  const name = fieldName(field);
  if (
    name === undefined ||
    !exitFields.has(name) ||
    !(
      ts.isPropertyAccessExpression(field) ||
      ts.isElementAccessExpression(field)
    )
  )
    return undefined;
  const source = call.getSourceFile();
  const line = source.getLineAndCharacterOfPosition(call.getStart()).line + 1;
  const at = first.getEnd();
  const subject = field.expression;
  const optional = field.questionDotToken !== undefined;
  if (second !== undefined)
    return isConstantMessage(second)
      ? {
          start: at,
          end: at,
          prefix: ", ",
          line,
          choice: leftover("the message is a constant"),
        }
      : upgrade(checker, subject, optional, second, line);
  if (!isPlainPath(subject))
    return {
      start: at,
      end: at,
      prefix: ", ",
      line,
      choice: leftover(
        `${oneLine(subject.getText())} is not a plain name, so naming it twice would run it twice`,
      ),
    };
  const choice = chooseMessage(
    checker,
    subject,
    readsOf(checker, subject, optional),
  );
  return { start: at, end: at, prefix: ", ", line, choice };
}

function upgrade(
  checker: ts.TypeChecker,
  subject: ts.Expression,
  optional: boolean,
  given: ts.Expression,
  line: number,
): Found | undefined {
  if (!isPlainPath(subject)) return undefined;
  const reads = readsOf(checker, subject, optional);
  const choice = chooseMessage(checker, subject, reads);
  const text = given.getText().replace(/\s+/g, "");
  return choice.kind === "message" &&
    choice.message !== text &&
    singleReads(reads).includes(text)
    ? { start: given.getStart(), end: given.getEnd(), prefix: "", line, choice }
    : undefined;
}

function findAll(checker: ts.TypeChecker, source: ts.SourceFile): Found[] {
  const found: Found[] = [];
  const visit = (node: ts.Node): void => {
    if (isExpectCall(node)) {
      const item = examine(checker, node);
      if (item !== undefined) found.push(item);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function collect(root: string, path: string, files: string[]): void {
  const full = resolve(root, path);
  if (!existsSync(full))
    throw new Error(
      `${path} does not exist. Repair: pass a file or folder inside this repository, such as tests.`,
    );
  if (statSync(full).isFile()) {
    if (full.endsWith(".ts")) files.push(full);
    return;
  }
  for (const entry of readdirSync(full, { withFileTypes: true }))
    if (!entry.name.startsWith(".") && !skippedFolders.has(entry.name))
      collect(root, join(path, entry.name), files);
}

function compilerOptions(root: string): ts.CompilerOptions {
  const configFile = join(root, "tsconfig.json");
  if (!existsSync(configFile)) return { strict: true, noEmit: true };
  const read = ts.readConfigFile(configFile, (file) => ts.sys.readFile(file));
  return ts.parseJsonConfigFileContent(read.config, ts.sys, root).options;
}

export function planExpectMessages(
  root: string,
  paths: readonly string[],
): ExpectMessagePlan {
  const files: string[] = [];
  for (const path of paths) collect(root, path, files);
  const program = ts.createProgram(files, compilerOptions(root));
  const checker = program.getTypeChecker();
  const rewritten: ExpectMessageRewrite[] = [];
  const leftovers: ExpectMessageLeftover[] = [];
  const texts = new Map<string, string>();
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (source === undefined) continue;
    const name = relative(root, file);
    let text = source.text;
    const found = findAll(checker, source);
    for (const { start, end, prefix, choice } of found.toReversed())
      if (choice.kind === "message")
        text = `${text.slice(0, start)}${prefix}${choice.message}${text.slice(end)}`;
    for (const { line, choice } of found)
      if (choice.kind === "message")
        rewritten.push({ file: name, line, message: choice.message });
      else leftovers.push({ file: name, line, reason: choice.reason });
    if (text !== source.text) texts.set(file, text);
  }
  return { rewritten, leftovers, texts };
}

const plural = (count: number, word: string) =>
  `${String(count)} ${word}${count === 1 ? "" : "s"}`;

const expectMessagesRefusal: EntryRefusal = {
  check: "lint:expect-messages",
  repair:
    "pass test folders or files that exist and that TypeScript can read, then run bun run lint:expect-messages <folders> again from the repository root.",
  exitCode: 2,
};

export function rewriteExpectMessages(
  argv: readonly string[],
  root: string,
): { readonly stdout: string; readonly stderr: string; readonly code: number } {
  try {
    const plan = planExpectMessages(root, argv.length > 0 ? argv : ["tests"]);
    for (const [file, text] of plan.texts) writeFileSync(file, text);
    const stdout = plan.leftovers
      .map(({ file, line, reason }) => `${file}:${String(line)} ${reason}\n`)
      .join("");
    const stderr = `Rewrote ${plural(plan.rewritten.length, "expect")} in ${plural(plan.texts.size, "file")}; ${String(plan.leftovers.length)} left for a person to fix.\n`;
    return { stdout, stderr, code: plan.leftovers.length > 0 ? 1 : 0 };
  } catch (error) {
    return {
      stdout: "",
      stderr: `${refusalOf(error, expectMessagesRefusal)}\n`,
      code: 2,
    };
  }
}

if (import.meta.main)
  await runEntry(expectMessagesRefusal, () => {
    const result = rewriteExpectMessages(process.argv.slice(2), process.cwd());
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.code;
  });
