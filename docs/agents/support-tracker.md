# Support tracker

Write this repository's own lines above or below the Marked block. Bootstrap wrote the block, and the Template upgrade rewrites it; a check refuses a hand edit inside it.

<!-- BEGIN:agent-repo-template-support-tracker -->

A support issue records a defect, weak test, stale doc or missing gate met outside a task, so it outlives the session. File one when a kernel or template command's output asks for it, or when the repository owner asks; the task keeps its own scope.

1. **Owner.** A fault in the kernel package: file **upstream** in `nathanvale/agent-cli-kernel`. A fault every repository made from the template would have, in the template's tooling (the files it copies into `scripts/`, `config/`, `.githooks/` and `.github/workflows/`, the test runner and its preload): file **upstream** in `nathanvale/agent-repo-template`. A fault in this repository's own code, tests, docs or words, including files the template first seeded: file in this repository.
2. **Search.** `gh issue list --repo <owner/repo> --state all --search "<words>"`. An open match gets your new evidence as a comment; a closed match gets a comment only when your evidence is new.
3. **Body.** What you saw; the command or `file:line` that shows it; traced or guess; the smallest fix; the gate that would hold it; `Related: #<n>` for an open map, spec or ticket it touches. Keep it to repository facts: no secret, token, personal path or personal data.
4. **File.** `gh issue create --repo <owner/repo> --title "<glossary words>" --body-file <file> --label needs-triage,<bug|enhancement>` (`bug` for a defect; `enhancement` for a weak test, stale doc or missing gate). Where the target lacks a label, file without it and say so in the body.
5. **Report.** Name the issue in your report. The repository owner triages it: promotion to `ready-for-agent` and attaching it to a map or spec are theirs.

A subagent returns the drafted title and body to the session that started it; that session files it.

<!-- END:agent-repo-template-support-tracker -->
