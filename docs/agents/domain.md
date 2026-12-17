# Domain docs

Write this repository's own lines above or below the Marked block. Bootstrap wrote the block, and the Template upgrade rewrites it; a check refuses a hand edit inside it.

<!-- BEGIN:agent-repo-template-domain-docs -->

Read the repository's words and decisions before exploring the code, so your names and proposals match them.

- **Words**: start at [GLOSSARY-MAP.md](../../GLOSSARY-MAP.md). It names the glossary that owns each word. [GLOSSARY.md](../../GLOSSARY.md) owns this repository's own words. Read every glossary the map lists for your topic.
- **Decisions**: `docs/adr/`, when it exists, holds the decision records, one file each. Read each record that touches the area you will change.
- **Conflict**: when your change contradicts a decision record, name the record and your reason, for example: _Contradicts ADR 0001 (its title), because..._
- **Gap**: a concept with no glossary word is invented language or a real gap. Run `domain-modeling` to record it.

<!-- END:agent-repo-template-domain-docs -->
