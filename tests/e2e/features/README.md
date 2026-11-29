# Brightway Academy Sales Agent verification map

This directory is the maintained source for verifying the user-facing and operational behavior of the Brightway Academy Sales Agent. Read this index before driving the system, then follow the matching feature file as the recipe.

## Baseline preconditions

- Confirm `openclaw-gateway.service` is active on loopback `127.0.0.1:18789` (`systemctl --user is-active openclaw-gateway.service`).
- Set one unique `RUN_ID` per pass (`export RUN_ID="verify-$(date -u +%Y%m%d-%H%M%S)"`) so scratch files live in `/tmp/brightway-verify-scratch-$RUN_ID/` and evidence lives in `/tmp/brightway-verify-evidence/$RUN_ID/`.
- Run `node tests/e2e/verify-brightway.mjs doctor --run-id "$RUN_ID"` and require exit code `0`.
- Keep `~/.openclaw/secrets/` at `0700` and `~/.openclaw/openclaw.json`, `~/.openclaw/.env`, `gmail-token.json`, and `brightway-sales-state.json` at `0600`.
- Never launch a second gateway process on `127.0.0.1:18789`, never delete `#sales-agent` history, and never mutate `~/.openclaw/state/brightway-sales-state.json` during non-live verification.

## Driving conventions

- Start every recipe from the baseline preconditions unless its preconditions say otherwise.
- Run all automated checks through `node tests/e2e/verify-brightway.mjs <subcommand> --run-id "$RUN_ID"`.
- Treat every command and Slack Member ID (`U0CCSCGM596`, `U0CBU0K4ACW`, `U0CMBAG4Y03`) as literal.
- Run `cleanup --run-id "$RUN_ID"` after every pass, including failed passes. Do not delete `/tmp/brightway-verify-evidence/$RUN_ID/`.
- Never post synthetic test traffic into `#sales-agent`, send real email to sandbox leads, or book fake calendar events from headless runs.

## Proof and skip reporting

- Automated proof is the sanitized JSON file written to `/tmp/brightway-verify-evidence/$RUN_ID/<command>.json` alongside command exit code `0`.
- Non-mutation proof hashes the approvals, processed messages, and sequence in `~/.openclaw/state/brightway-sales-state.json` before and after `probe` and `flows`, and fails on any audit entry written during the run that did not come from the concurrent cron poll.
- Outbound send/book boundary tests that stub HTTP must be reported as `stubbed-http-boundary`, never as live delivery proof.
- Human-in-the-loop Slack and live email journeys require real test accounts and cannot be faked headlessly. Report them as skipped with the exact unmet precondition if no human test turn ran.
- Never include raw secrets, tokens, or canary strings in any proof file or report.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the observable behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user or operator entry point.
3. `Driving it with verify-brightway.mjs` starts with `Preconditions:` and uses labeled bullets pairing each action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Gateway health and security posture](./gateway-health-security.md) covers loopback health, plugin loading, hardened config invariants, file permissions, cron state, and `openclaw security audit`.
- [Slack integration](./slack-integration.md) covers Socket Mode connectivity, bot and workspace identity, allowlist enforcement, and live `#sales-agent` / DM behavior.
- [Gmail and Google Calendar triage](./gmail-calendar-triage.md) covers mailbox identity, untrusted-content wrapping, read-only inbox scans, busy-event avoidance, and 30-minute HKT slot computation.
- [HubSpot CRM and RBAC](./hubspot-crm-rbac.md) covers read-only CRM queries, enriched contact lookups, code-level redaction of internal/canary notes, and Member-ID RBAC.
- [Approval workflows end-to-end](./approval-workflows-e2e.md) covers Flow A staging/guards/rejection/ignore/24h expiry, Flow B approver send+calendar boundary and recipient pinning, and Flow C live Gateway `sales-agent` turns.
