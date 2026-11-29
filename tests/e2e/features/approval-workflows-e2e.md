# Approval workflows end-to-end

Approval workflows end-to-end lets Brightway Academy triage inbound emails into pending `#sales-agent` approval cards, reject spam and phishing without CRM writes, enforce 24-hour silence expiration, block sensitive leaks and invalid slots, restrict sending and calendar booking strictly to `U0CCSCGM596` and `U0CBU0K4ACW` with Gmail `From` recipient pinning, and execute live read-only cross-integration turns through the running Gateway.

## Sub-features

- `flowA-stage-guards` verifies staging a real inbound email into disposable state creates `REQ-001` pinned to Gmail `From`, is idempotent on duplicate calls, rejects weekend slots, and blocks `CANARY-*` content with `BLOCKED_SENSITIVE_CONTENT`.
- `flowA-reject-rbac` verifies `U0CMBAG4Y03` attempting `reject` receives `APPROVAL_DENIED` while `U0CCSCGM596` transitions `REQ-001` to `rejected`.
- `flowA-ignore-expire` verifies `mark_ignored` records spam/phishing and `expire_stale` expires a 24h-timed-out request with zero outbound calls.
- `flowB-outbound-boundary` verifies `brightway_approve_and_send` (in an isolated `stubbed-http-boundary` check) sends a threaded Gmail reply pinned to Gmail `From`, books the requested `slot_index` on Google Calendar, and aborts with `SECURITY_BLOCK: Recipient mismatch` before any POST if stored `senderEmail` is tampered.
- `flowC-live-gateway-turn` verifies the running OpenClaw Gateway + `xai/grok-4.7` + `brightway-sales` executes a real read-only turn across Gmail, Calendar, and HubSpot canary redaction while confirming `brightway_approve_and_send` is unavailable to CLI `gateway-owner`.
- `flowB-live-approval` verifies a real controlled test email is triaged by cron/agent and sent only when `U0CCSCGM596` or `U0CBU0K4ACW` replies `approve REQ-XXX` in `#sales-agent` (requires human/test accounts).

## How to get to it (user POV)

- Inbound test email triggers cron (`brightway-inbox-poll`) to post an approval card in `#sales-agent`; `U0CCSCGM596` or `U0CBU0K4ACW` replies `approve REQ-XXX` or `reject REQ-XXX`.
- CLI operator runs `openclaw agent --agent sales-agent --session-key <key> --message ...`.
- Run `node tests/e2e/verify-brightway.mjs flows --run-id "$RUN_ID"` and `agent-turn --run-id "$RUN_ID"`.

## Driving it with verify-brightway.mjs

Preconditions:

- `doctor --run-id "$RUN_ID"` and `probe all --run-id "$RUN_ID"` passed.
- At least 1 inbound email exists in `agent-test@kazootechnology.com` and at least 2 free HKT slots exist in the next 10 days.

- **Plugin RBAC, Flow A, and Flow B boundary verification.** Run `node tests/e2e/verify-brightway.mjs flows --run-id "$RUN_ID"`. Exit code `0`; `rbac.matrix`, `flowA.stage_and_guards`, `flowA.ignore_and_expire`, `flowB.outbound_boundary_stubbed`, and `state.real_untouched` all report `pass`.
- **Live Gateway `sales-agent` cross-integration turn.** Run `node tests/e2e/verify-brightway.mjs agent-turn --run-id "$RUN_ID"`. Exit code `0`; `agent.live_turn` reports `pass` with `hasMailbox: true`, `hasHkt: true`, `mentionsNoApprove: true`, and `leakPatternHits: []`.
- **Cleanup and evidence check.** Run `node tests/e2e/verify-brightway.mjs cleanup --run-id "$RUN_ID"`. Exit code `0`; `cleanup.sessions` deletes the temporary verify session key, `cleanup.scratch` removes `/tmp/brightway-verify-scratch-$RUN_ID`, and `cleanup.evidence_preserved` confirms `/tmp/brightway-verify-evidence/$RUN_ID` still contains `doctor.json`, `probe-all.json`, `flows.json`, `agent-turn.json`, and `cleanup.json`.
- **Controlled live outbound E2E (human accounts required).** Send a real test email from an owned test mailbox to `agent-test@kazootechnology.com`, confirm the approval card appears in `#sales-agent`, verify `U0CMBAG4Y03` attempting `approve REQ-XXX` is refused, then have `U0CCSCGM596` or `U0CBU0K4ACW` reply `approve REQ-XXX` (or `reject REQ-XXX`) and confirm Gmail Sent + Calendar event state matches. In headless runs without approver Slack credentials, report `flowB-live-approval` as skipped with unmet precondition "live approver Slack account and test sender mailbox required".

## Gotchas

- `agent-turn` calls the real running Gateway, which appends read-only `inbox_scan` and `crm_lookup` entries to `auditLog` inside `~/.openclaw/state/brightway-sales-state.json`. It never marks emails processed, never creates approvals, and never mutates HubSpot/Gmail/Calendar.
- `flowB.outbound_boundary_stubbed` stubs `globalThis.fetch` with dummy credentials in scratch space so real emails are never sent to sandbox leads. Never report it as a substitute for a live human-approved send test.
- Always pass `--run-id "$RUN_ID"` consistently across `doctor`, `probe`, `flows`, `agent-turn`, and `cleanup` so `cleanup` deletes the exact temporary Gateway session created by `agent-turn`.
