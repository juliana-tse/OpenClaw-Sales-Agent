# End-to-end verification

These checks drive the real Brightway Academy Sales Agent stack: the shared `openclaw-gateway.service` on `127.0.0.1:18789`, the `sales-agent` agent on `xai/grok-4.7`, the local plugin `plugins/brightway-sales/`, and the helper scripts under `skills/`. They write sanitized JSON evidence that survives teardown. They are not part of `npm test`, because they need the live gateway and real Slack, Google, and HubSpot credentials.

Read [`features/README.md`](features/README.md) before driving a feature. Each file in `features/` is the maintained recipe for one integration or flow.

## Quick start

```bash
npm run test:e2e         # doctor, read-only probes, plugin flows, then cleanup
npm run test:e2e:agent   # the same, plus one real sales-agent LLM turn
```

The runner skips with exit code `0` when the `openclaw` CLI or `~/.openclaw/openclaw.json` is missing. Otherwise it stops at the first failing step, always runs cleanup, and prints the evidence directory.

## Launch

This repo operates a **single shared live gateway** connected to the sandbox Slack (`kazoointerview.slack.com`, `#sales-agent` `C0CN6URRCLQ`), Gmail (`agent-test@kazootechnology.com`), Google Calendar, and HubSpot. Two gateway instances cannot bind `127.0.0.1:18789` or share Slack Socket Mode. Never spawn a second gateway or kill the shared service.

Start the gateway only if it is stopped, then wait until it is ready:

```bash
systemctl --user is-active openclaw-gateway.service || systemctl --user start openclaw-gateway.service
openclaw gateway health --json
```

Ready means `openclaw gateway health --json` exits `0` with:
- `"ok": true` and `"coreReady": true`
- `"plugins.loaded"` containing `"brightway-sales"`, `"slack"`, and `"xai"`, and `"plugins.errors": []`
- `"channels.slack.connected": true` and `"channels.slack.lifecycle": "ready"`
- `"defaultAgentId": "sales-agent"`

When running subcommands by hand, pick one `RUN_ID` for the whole pass so scratch state, temporary sessions, and evidence stay isolated:

```bash
export RUN_ID="verify-$(date -u +%Y%m%d-%H%M%S)"
```

## Doctor

Run this read-only check first, and whenever anything looks off:

```bash
node tests/e2e/verify-brightway.mjs doctor --run-id "$RUN_ID"
```

Add `--audit` (about 55 seconds) to include `openclaw security audit --json` (`summary.critical === 0`, `secretDiagnostics === []`).

`doctor` checks:
- Gateway health, loaded plugins, and `sales-agent` readiness.
- `openclaw config validate` and the hardening invariants in `~/.openclaw/openclaw.json`: loopback bind, `exec.security=deny`, `elevated=false`, `session-memory=false`, Slack allowlists, exactly 3 CRM IDs and 2 approver IDs, and `toolsBySender` denials.
- File permissions: `0700` on `~/.openclaw/secrets`, `0600` on `openclaw.json`, `.env`, `gmail-token.json`, and `brightway-sales-state.json`.
- Cron posture: `brightway-inbox-poll` (`78946459-8f72-4887-b064-e9e9b95ffd41`) present and `Memory Dreaming Promotion` disabled.

## Drive

- **Live read-only integration probes**: Slack Socket Mode, Gmail OAuth with `google.js` and `brightway_inbox_scan`, Calendar with `google.js` and `brightway_calendar_slots`, HubSpot with `hubspot.js`, `brightway_crm_lookup`, and canary redaction.
  ```bash
  node tests/e2e/verify-brightway.mjs probe all --run-id "$RUN_ID"
  ```
  Single targets: `probe slack`, `probe gmail`, `probe calendar`, `probe hubspot`.

- **Plugin RBAC matrix and approval flows**: 7 caller identities; Flow A staging, idempotency, weekend, canary, and HubSpot-logging (`CRM_NOT_LOGGED`) guards, non-approver reject denial, approver reject, `mark_ignored`, and 24h expiry on disposable state; Flow B `brightway_approve_and_send` against a stubbed HTTP boundary, plus the recipient-tamper `SECURITY_BLOCK`.
  ```bash
  node tests/e2e/verify-brightway.mjs flows --run-id "$RUN_ID"
  ```

- **Live gateway `sales-agent` LLM turn**: real gateway, `xai/grok-4.7`, and `brightway-sales` tools in an isolated session key with no `--deliver`. Verifies Gmail, Calendar, HubSpot canary redaction, and `gateway-owner` approval denial.
  ```bash
  node tests/e2e/verify-brightway.mjs agent-turn --run-id "$RUN_ID"
  ```

- **Human-in-the-loop checks**: a live unauthorized Slack member query in `#sales-agent`, live test-email triage, and live approver `approve REQ-XXX` / `reject REQ-XXX`. Follow [`features/slack-integration.md`](features/slack-integration.md) and [`features/approval-workflows-e2e.md`](features/approval-workflows-e2e.md). Never impersonate a Slack user or send unsolicited external mail from a headless run.

## Evidence

Every subcommand writes a sanitized JSON report (mode `0600`) outside the repo:

```text
/tmp/brightway-verify-evidence/<RUN_ID>/<command>.json
```

Proof standards:
- Exercise real code paths: the `openclaw` CLI, `skills/*/scripts/*.js`, `plugins/brightway-sales/`, and the live gateway. Stubs are allowed only at the outbound send/book HTTP boundary (`flowB.outbound_boundary_stubbed`) and are labeled `mode: "stubbed-http-boundary"`.
- Verify non-effects: `probe` and `flows` assert that the approvals, processed messages, and sequence in `~/.openclaw/state/brightway-sales-state.json` are unchanged and that every audit entry written during the run came from the concurrent 3-minute cron poll.
- Never write raw tokens, OAuth files, canary strings (`CANARY-*`), or `INTERNAL - do not share` bodies into evidence or git. The script scrubs these patterns before writing reports and fails a check if one appears in plugin or agent output.

## Cleanup

Run cleanup after every pass, passing or failing (the npm runner does this for you):

```bash
node tests/e2e/verify-brightway.mjs cleanup --run-id "$RUN_ID"
```

Cleanup deletes only the gateway sessions recorded by this `RUN_ID` and `/tmp/brightway-verify-scratch-$RUN_ID/`. It never restarts the gateway, never touches the live state file or `#sales-agent`, and never removes the evidence directory.

## Helpers called by `probe`

- `node skills/google-mail-calendar/scripts/google.js auth status`
- `node skills/google-mail-calendar/scripts/google.js gmail list --max 15`
- `node skills/google-mail-calendar/scripts/google.js calendar list --days 14`
- `(set -a && . ~/.openclaw/.env && set +a && node skills/hubspot-crm/scripts/hubspot.js contacts list --limit 3)`
