# Repository glossary

This file owns this repository's domain words.
Follow [the glossary map](GLOSSARY-MAP.md) for context glossaries.
While designing, run `domain-modeling`: it finds the terms and records them here.

## Language

Add terms as `**Term**:` followed by their meaning.
Use `_Avoid_:` for words a name must refuse.

### Domain words

**Portal**:
A school's Compass Education web application hosted at an HTTPS **Portal origin**.

**Portal origin**:
The validated HTTPS origin (`https://<host>[:<port>]`) of a school's Compass **Portal**.

**Login path**:
A validated relative path on a **Portal origin** where the sign-in form is served.

**Session**:
An authenticated **Portal** cookie string stored in macOS **Keychain** under service `compass.session`.

**Redacted session**:
A branded wrapper around a **Session** cookie whose string and JSON representations render `[REDACTED]`.

**Redacted password**:
A branded wrapper around a **Portal** password whose string and JSON representations render `[REDACTED]`.

**Secret text**:
Diagnostic or error text scrubbed of any **Redacted password** or **Redacted session** bytes before emission.

**Timeout milliseconds**:
A validated integer budget between `1_000` and `300_000` milliseconds governing a **Browser login** run.

**Iso timestamp**:
A validated UTC ISO 8601 timestamp string recorded when a **Circuit breaker** opens.

**Root login config**:
The root-owned JSON configuration file specifying **Portal origin**, **Login path**, username, **Chromium** executable path, **Helper lock** path, **Circuit breaker** path, **Timeout milliseconds**, and **Login selectors**.

**Root chain**:
The directory ancestry from the filesystem root to a protected file, verified for expected UID ownership and non-writability.

**Executable custody**:
Ownership, non-writability, `O_NOFOLLOW`, and **Root chain** checks verified on the **Chromium** executable before launch.

**Circuit breaker**:
A helper-owned atomic state file that trips open after a single login failure and stays open until reset via `--reset-circuit`.

**Circuit open cause**:
The closed union of failure causes recorded inside an open **Circuit breaker** state file.

**Circuit reset**:
Manual recovery operation (`--reset-circuit`) that restores a **Circuit breaker** state file to `closed`.

**Helper lock**:
A helper-owned exclusive lock file that serializes concurrent **Login helper** runs.

**Login helper**:
The standalone root-owned **Playwright** **Session** exchange CLI (`compass-login-helper`).

**Helper host**:
The minimal composition root seam supplying config path, expected UID, **Credential loader**, **Security keychain**, clock, stderr sink, and **Helper signal** hooks to **Login helper**.

**Helper signal**:
A `SIGINT` or `SIGTERM` termination signal delivered to **Login helper** (first signal aborts cleanly; second signal exits `128 + signal`).

**Keychain**:
macOS Keychain accessed through `/usr/bin/security -i` using the `compass.session` service contract.

**Security keychain**:
The bounded `/usr/bin/security -i` **Keychain** adapter enforcing minimal environment, 4 KiB drain cap, and two-stage **Process group** shutdown.

**Login credentials**:
The validated **Portal** username, **Redacted password**, **Portal origin**, **Login path**, and **Login selectors** loaded for one login run.

**Credential loader**:
The Strangler Fig seam that resolves **Login credentials** from **Root login config** and the single-secret password channel.

**Login selectors**:
The CSS selector set in **Root login config** locating the **Portal** sign-in form inputs, submit button, optional alternate sign-in button, post-login marker, MFA marker, CAPTCHA marker, and error marker.

**Chromium**:
The pinned Chromium browser executable launched by **Playwright** in an ephemeral profile to perform **Portal** sign-in.

**Playwright**:
The `playwright-core` browser automation runtime used by **Login helper** to drive **Chromium**.

**Acl**:
An APFS access control list entry inspected on **Root login config** to verify read-only custody.

**Browser login**:
One isolated **Playwright** sign-in attempt against a **Portal origin** that either mints a **Session** or returns a closed **Login outcome**.

**Login outcome**:
The closed discriminated union of minted, reset, refusal, handoff, or transient results produced by **Login helper** and **Browser login**.

**Process group**:
A detached POSIX process group managed with two-stage `SIGTERM`/`SIGKILL` shutdown and bounded stream draining.

**State guard**:
The **Helper lock** and **Circuit breaker** persistence boundary protecting concurrent and repeated **Login helper** runs.

## Words that need a qualifier
