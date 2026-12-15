# Coding standards

Write this repository's own rules in this file, above or below the Marked block.
Bootstrap wrote the block, and the Template upgrade rewrites it. Never edit
inside it: a check refuses a hand edit and tells you to restore the block.

<!-- BEGIN:agent-repo-template-coding-standards -->

## Standards sources

A reviewer loads these standards sources, all inside this repository:

- this file;
- [GLOSSARY.md](GLOSSARY.md) and every glossary [GLOSSARY-MAP.md](GLOSSARY-MAP.md)
  links, because names come from the glossary;
- the checks this block lists. Their refusal messages are the standard for
  every mechanical rule.

## Template rules

Cite a rule as "CODING_STANDARDS.md" plus its ID. An ID stays the same across
rewrites, so a citation keeps pointing at its rule. The template's IDs start
with `T`, so they never clash with a repository's own rules.

| ID | Rule                                                                                                                       | Mark      | Witness                                                                                | Gate                                    | Guide     |
| -- | -------------------------------------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------- | --------------------------------------- | --------- |
| T1 | Copy a proven setup from its canonical source before writing your own                                                      | judgement | the repository owner asked for proven setups to be reused, not rewritten               | none                                    | [T1](#t1) |
| T5 | Prove a change against the real artifact (the real command, the planted fault, a generated repository), never a proxy      | judgement | a change passed against a mock and failed in the real command                          | none                                    | [T5](#t5) |
| T6 | Output written for agents prints failures only, one line per finding, with a docs link                                     | judgement | a success table in agent output buried the one failing line                            | none                                    | [T6](#t6) |

Mark: **judgement** means the reviewer weighs the change against the guide.

Rules a tool enforces are left out, and the reviewer skips them. The checks
that enforce them: the suppression ratchet, the Names check, the glossary
contract, and the File size gate.

### T1

Look for the setup in its canonical source (the skills repository for lint,
test and Fallow settings, the kernel for command-line contracts) and copy it,
adapted to this repository. Write your own only when the source has nothing, and
say so in the pull request. A copy keeps its source's names, so a later move
can diff the two. Example: `tests/support/loopback-connect-probe.ts` is kept as
the source repository wrote it, so generated repositories switch with an import
change only. See [that file](tests/support/loopback-connect-probe.ts).

### T5

Show that a change works by running the real thing: the command a person runs,
the Negative control kept as a Planted fault, a repository Bootstrap generated. A stand-in
that shares only the name, such as a mock of the tool under test or a hand-made
fixture where a real generated repository is cheap, proves the stand-in. If the
real run is impossible, say so as a proof gap. Example: the Bootstrap tests
generate a repository into a temporary folder and run its own commands. See
[tests/template/bootstrap](tests/template/bootstrap).

### T6

Anything an agent reads prints failures only, never a success table, with one
line per finding and a link to the page that explains the rule. Long logs go to
a file the line names. Success is silence and an exit code. Example: the Names
check writes one line per problem to standard error and exits 1. See
[scripts/check-names.ts](scripts/check-names.ts).

## Overrides of the smell baseline

The review skill's baseline flags some patterns this template endorses.
Do not report them:

- **Middle Man.** Glue scripts and front-door command modules that only delegate.
- **Duplicated Code.** Setup copied from skills or the kernel under T1, and the
  scripts Bootstrap copies until the Toolkit split.
- **Speculative Generality.** Workspace-ready checks, such as the
  `packages/<name>/src` refusal, that guard a shape no package has yet.
- **Recorded hits.** An entry is a known violation kept on purpose. Remove it
  only by fixing the violation, never as dead data.

<!-- END:agent-repo-template-coding-standards -->
