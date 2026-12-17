# Copilot code review instructions

- **Read first:** read the ticket the pull request closes (`Closes #N` in the pull request body) and the spec it names under Parent, then judge the diff against the ticket's acceptance criteria. If you cannot open the issue, use the acceptance criteria quoted in the pull request body.
- **Cite rules:** review against `CODING_STANDARDS.md` and `GLOSSARY.md`.
- **Skip baseline overrides:** skip the patterns listed under "Overrides of the smell baseline" in `CODING_STANDARDS.md`.
