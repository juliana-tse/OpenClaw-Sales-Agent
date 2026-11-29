# Gateway health and security posture

Gateway health and security posture lets an operator verify that the OpenClaw `2026.11.10` service is running locally on loopback only, loads the `brightway-sales`, `slack`, and `xai` plugins without errors, enforces least-privilege config and file permissions, keeps memory dreaming disabled, and passes `openclaw security audit` with zero critical findings.

## Sub-features

- `gw-health` confirms the systemd user service answers `openclaw gateway health --json` with `coreReady: true` and `sales-agent` active.
- `gw-config` validates `~/.openclaw/openclaw.json` syntax and least-privilege security invariants (loopback bind, `exec.security=deny`, `elevated=false`, `session-memory=false`, allowlisted Slack IDs, `toolsBySender` restrictions).
- `gw-perms` verifies `0700` on `~/.openclaw/secrets` and `0600` on secret, config, env, and state files.
- `gw-cron` checks that `brightway-inbox-poll` (`78946459-8f72-4887-b064-e9e9b95ffd41`) exists and `Memory Dreaming Promotion` is disabled.
- `gw-audit` runs `openclaw security audit --json` and asserts `summary.critical === 0` and zero secret diagnostics.

## How to get to it (user POV)

- Run `openclaw gateway status` or `openclaw gateway health --json` on the VM.
- Run `openclaw config validate` and `openclaw cron list --all`.
- Run `openclaw security audit --json`.
- Run `node tests/e2e/verify-brightway.mjs doctor --audit --run-id "$RUN_ID"`.

## Driving it with verify-brightway.mjs

Preconditions:

- `openclaw-gateway.service` is active on `127.0.0.1:18789`.
- `~/.openclaw/openclaw.json` and `~/.openclaw/.env` exist on the host.
- `RUN_ID` is exported in the shell.

- **Fast health and config check.** Run `node tests/e2e/verify-brightway.mjs doctor --run-id "$RUN_ID"`. Exit code `0`, `gateway.health`, `config.validate`, `config.hardening`, and `permissions.secrets` report `pass`, and `security.audit` reports `skip`.
- **Full security audit.** Run `node tests/e2e/verify-brightway.mjs doctor --audit --run-id "$RUN_ID"`. Exit code `0` and `security.audit` reports `pass` with `critical=0` and `secretDiagnosticsCount=0`.
- **Cron readiness check.** Inspect `cron.posture` in `/tmp/brightway-verify-evidence/$RUN_ID/doctor.json`. `dreamDisabled` is `true` and `pollPresent` is `true`. Before final submission, `pollDisabled` must be `false` (enable with `openclaw cron enable 78946459-8f72-4887-b064-e9e9b95ffd41`).
- **Proof.** Inspect `/tmp/brightway-verify-evidence/$RUN_ID/doctor.json`. The file exists with mode `0600`, `ok: true`, and zero redacted secret tokens.

## Gotchas

- `openclaw security audit --json` takes roughly 50 to 60 seconds. Use `--audit` when verifying security posture or before submission rather than assuming a timeout is a hang.
- `cron.posture` returns `warn` while `brightway-inbox-poll` is intentionally disabled during manual pre-submission testing; it does not fail `doctor`, so check `pollDisabled` explicitly before declaring submission readiness.
- `openclaw gateway status` notes a host-level `TimeoutStopSec=5s` systemd advisory; that is an OS unit default, not a gateway failure.
