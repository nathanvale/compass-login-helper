---
applyTo: "src/**/*.ts,scripts/**/*.ts"
excludeAgent: "cloud-agent"
---

# Source file review checks

Check every changed file in `src/` and `scripts/` for these bug classes:

- **Git environment and safety:** every `git` call strips `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR` and similar repository override variables, and keeps the git safety settings (`GIT_OPTIONAL_LOCKS=0`, `GIT_NO_LAZY_FETCH=1`, bounded timeout).
- **Truncated output:** partial or truncated process or stream output is refused rather than silently accepted.
- **Malformed input:** malformed, missing or unexpected input fails closed instead of falling back or guessing.
- **Migration parity:** when replacing or removing code, check that every behaviour, flag and setting of the removed code is kept unless the ticket explicitly drops it.
- **Actionable refusals:** every refusal names its cause and a `Repair:` action.
