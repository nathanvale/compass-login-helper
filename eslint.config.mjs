import "agent-gates/package.json" with { type: "json" };
import js from "@eslint/js";
import { kernelLint } from "agent-cli-kernel/lint";
import kernelRules from "agent-cli-kernel/lint-rules";
import tseslint from "typescript-eslint";
import antiSlop from "./config/anti-slop-rules.mjs";
import entryRules, { signalEntries } from "./config/entry-rules.mjs";
import kernelTestRules from "./config/kernel-test-rules.mjs";
import payloadRules from "./config/payload-rules.mjs";
import platformRules from "./config/platform-rules.mjs";
import gitEnvironmentRules from "./config/git-environment-rules.mjs";
import processRunnerOnlyRules from "./config/process-runner-only.mjs";
import templateRules from "./config/template-rules.mjs";
import testApiRules from "./config/test-api-rules.mjs";
import testRules from "./config/test-rules.mjs";

const bunBuiltInReaders = [
  "yaml",
  "js-yaml",
  "smol-toml",
  "@iarna/toml",
  "toml",
  "jsonc-parser",
  "json5",
  "strip-json-comments",
];
const bunBuiltInReaderMessage =
  "Use Bun's built-in reader: Bun.YAML, Bun.TOML or Bun.JSONC.";

const repository = {
  rules: {
    ...kernelTestRules.rules,
    ...templateRules.rules,
    ...testApiRules.rules,
    ...testRules.rules,
    ...platformRules.rules,
    ...payloadRules.rules,
    ...processRunnerOnlyRules.rules,
    ...gitEnvironmentRules.rules,
    ...entryRules.rules,
    ...kernelRules.rules,
  },
};

const moduleMockingExemptions = [
  {
    path: "tests/support/quiet-test-output.ts",
    reason:
      "The template's test API wrapper replaces bun:test once, in the test preload, so every test file sees the wrapped test and afterEach; no test file mocks a module.",
  },
];

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "coverage/**",
      ".fallow/**",
      ".worktrees/**",
      ".review/**",
    ],
  },
  { linterOptions: { noInlineConfig: true } },
  ...kernelLint({
    rootDir: import.meta.dirname,
    srcDir: "src",
    testDirs: ["tests"],
    addons: [],
    plugin: repository,
  }),
  {
    files: ["scripts/**/*.ts"],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { repository },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: false },
      ],
      "no-console": "error",
      "repository/no-locale-compare": "error",
      "repository/no-in-operator": "error",
    },
  },
  {
    files: ["examples/**/*.ts"],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { repository },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "never" },
      ],
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: false },
      ],
      "no-console": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='process'][callee.property.name='exit']",
          message:
            "Set process.exitCode and let the run end; process.exit can cut a write to a pipe short.",
        },
      ],
      "repository/no-locale-compare": "error",
      "repository/no-in-operator": "error",
    },
  },
  {
    files: ["**/*.{ts,mts,cts,mjs}"],
    plugins: { repository },
    rules: {
      "repository/no-comments": "error",
      "repository/no-host-path-literal": "error",
    },
  },
  {
    files: ["**/*.ts.txt"],
    languageOptions: { parser: tseslint.parser },
    plugins: { repository: repository },
    rules: { "repository/no-comments": "error" },
  },
  {
    files: ["src/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}"],
    plugins: { repository },
    rules: {
      "repository/no-loose-source-with-subjects": "error",
    },
  },
  {
    files: ["tests/**/*.{ts,mts,cts}", "**/*.test.{ts,mts,cts}"],
    plugins: { repository },
    rules: {
      "repository/no-locale-compare": "error",
      "repository/no-in-operator": "error",
      "repository/require-to-throw-message": "error",
      "repository/require-exit-code-message": "error",
      "repository/no-collapsed-boolean-expect": "error",
      "repository/require-awaited-async-expect": "error",
      "repository/tests-use-test-folder": "error",
      "repository/tests-no-sleep": "error",
      "repository/tests-no-only": "error",
      "repository/tests-use-bounded-wait": "error",
      "repository/tests-skip-reason": "error",
      "repository/tests-stub-tools": "error",
    },
  },
  {
    files: [
      "src/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}",
      "scripts/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}",
    ],
    ignores: ["scripts/process-runner.ts"],
    plugins: { repository },
    rules: { "repository/process-runner-only": "error" },
  },
  {
    files: ["tests/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}"],
    plugins: { repository },
    rules: {
      "repository/process-runner-only": ["error", { spawns: "detached" }],
    },
  },
  {
    files: [
      "src/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}",
      "scripts/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}",
      "tests/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}",
    ],
    plugins: { repository },
    rules: { "repository/git-spawn-environment": "error" },
  },
  {
    files: ["src/**/*.ts", "scripts/**/*.ts"],
    ignores: signalEntries.map(({ path }) => path),
    plugins: { repository },
    rules: { "repository/entry-names-repair": "error" },
  },
  {
    files: [
      "src/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}",
      "scripts/**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}",
    ],
    plugins: { repository },
    rules: { "repository/git-spawn-safety": "error" },
  },
  {
    files: ["**/*.{mts,cts,tsx,jsx}"],
    languageOptions: { parser: tseslint.parser },
  },
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    plugins: { "anti-slop": antiSlop },
    rules: {
      "anti-slop/no-chained-type-assertions": "error",
      "anti-slop/no-accumulating-spread": "error",
      "anti-slop/no-widen-then-assert": "error",
      "anti-slop/no-unknown-type-aliases": "error",
      "anti-slop/no-module-mocking": "error",
      "anti-slop/no-reduce-accumulator-copy": "error",
    },
  },
  {
    files: moduleMockingExemptions.map(({ path }) => path),
    rules: { "anti-slop/no-module-mocking": "off" },
  },
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: bunBuiltInReaders.map((name) => ({
            name,
            message: bunBuiltInReaderMessage,
          })),
          patterns: [
            {
              group: bunBuiltInReaders.map((name) => `${name}/*`),
              message: bunBuiltInReaderMessage,
            },
          ],
        },
      ],
    },
  },
  {
    files: ["**/*.{ts,mts,cts}"],
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { args: "all", argsIgnorePattern: "^_" },
      ],
    },
  },
);
