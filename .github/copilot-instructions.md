# Copilot code review instructions

- **Read first:** read the ticket the pull request closes (`Closes #N` in the pull request body) and the spec it names under Parent, then judge the diff against the ticket's acceptance criteria. If you cannot open the issue, use the acceptance criteria quoted in the pull request body.
- **Cite rules:** review against `CODING_STANDARDS.md` and `GLOSSARY.md`. Cite each rule finding as `CODING_STANDARDS.md T<n>`.
- **Skip gated rules:** skip checks enforced by gates (Names check, File size gate, suppression ratchet, Glossary contract, lint, format, typecheck) and the patterns listed under "Overrides of the smell baseline" in `CODING_STANDARDS.md`.
- **Bug classes to check on every change:**
  - Truncated output is refused.
  - Malformed input fails closed.
  - A migration keeps the removed code's behaviour.
  - Every refusal names its cause and a `Repair:`.
