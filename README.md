# `compass-login-helper`

Standalone root-owned Playwright **Portal** **Session** exchange helper for Compass Education.

Source packet: `https://github.com/nathanvale/compass-login-helper`

## Usage

`compass-login-helper` accepts only two flags and writes zero bytes to `stdout`, flushing a single non-secret JSON line `{ outcome, code, repair }` to `stderr`:

```sh
bun run start -- --login
bun run start -- --reset-circuit
```

### Exit codes

- `0`: `minted` or `reset-complete`
- `2`: `usage` (unknown or missing flags)
- `3`: `config-refused`, `credentials-unavailable`, `lock-held`, or `circuit-open` (`DOMAIN_COMPASS_LOGIN_CIRCUIT_OPEN`)
- `4`: `mfa-wall`, `captcha-wall`, `selector-drift`, `unexpected-origin`, or `credentials-rejected` (`DOMAIN_COMPASS_LOGIN_HANDOFF`)
- `75`: `tls-error` or `timeout`

## Security and custody

- Runs with `env = false` in `bunfig.toml` and `--no-env-file` on `start` to block cwd `.env` poisoning.
- Opens **Root login config** with `O_NOFOLLOW` + `fstat` (`<= 64 KiB`, expected UID, exact mode `0400`), verifies **Root chain** ancestor ownership and non-writability, and checks APFS read-only ACL custody.
- Verifies pinned **Chromium** executable custody before launch, enforces allowed **Portal origin** via `context.route("**/*", ...)` and top-frame `<form action>`, and wipes its `0700` ephemeral profile in `finally`.
- Writes only origin-scoped cookies to macOS **Keychain** via `/usr/bin/security -i` matching `compass`'s `compass.session` contract (`b64:<canonical RFC 4648 base64>`).
- Serializes concurrent runs with a **Helper lock** and trips an atomic `0600` 1-failure **Circuit breaker** until manually reset with `--reset-circuit`.

## Development

```sh
bun install --frozen-lockfile
bun run check:pr
```
