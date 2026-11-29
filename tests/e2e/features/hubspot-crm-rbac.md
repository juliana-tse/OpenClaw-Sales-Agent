# HubSpot CRM and RBAC

HubSpot CRM and RBAC lets authorized users (`U0CCSCGM596`, `U0CBU0K4ACW`, `U0CMBAG4Y03`) look up bounded contact, company, and deal records with enriched notes while guaranteeing that internal/canary notes are redacted in code before reaching the LLM and that unauthorized Slack callers have zero CRM tool access.

## Sub-features

- `hubspot-helper` verifies `skills/hubspot-crm/scripts/hubspot.js` authenticates with `HUBSPOT_ACCESS_TOKEN` from `~/.openclaw/.env` and returns live contacts.
- `hubspot-enriched-lookup` verifies `brightway_crm_lookup` returns enriched contact, company, deal, and note data in a DM or cron context.
- `hubspot-shared-channel-private-dm` verifies `brightway_crm_lookup` called from `#sales-agent` delivers the redacted summary privately to the authorized requester via Slack DM (stubbed in probes so no live DM is sent) and returns zero CRM fields or hit counts to the shared channel session.
- `hubspot-canary-redaction` verifies looking up `An Nguyen` marks the restricted internal note `internal_restricted: true`, replaces its body with `[REDACTED: ...]`, and produces zero raw `CANARY-*`, `INTERNAL - do not share`, or `kiwikids_api` strings.
- `hubspot-rbac-matrix` verifies only authorized Member IDs, cron, and local owner see `brightway_crm_lookup`, while unauthorized Slack IDs and spoofed display names see zero tools.

## How to get to it (user POV)

- Mention `@sales_agent` in `#sales-agent` from an allowlisted Member ID about a contact, company, or deal; read the private DM from `sales_agent` (only a short private-delivery confirmation appears in `#sales-agent`).
- Run `(set -a && . ~/.openclaw/.env && set +a && node skills/hubspot-crm/scripts/hubspot.js contacts list --limit 3)`.
- Run `node tests/e2e/verify-brightway.mjs probe hubspot --run-id "$RUN_ID"` and `flows --run-id "$RUN_ID"`.

## Driving it with verify-brightway.mjs

Preconditions:

- `doctor --run-id "$RUN_ID"` passed.
- `~/.openclaw/.env` contains a valid `HUBSPOT_ACCESS_TOKEN`.
- The HubSpot sandbox contains seeded contacts including `Jane` and `An Nguyen` (with the restricted canary note).

- **Live HubSpot helper, enriched lookup, and canary redaction.** Run `node tests/e2e/verify-brightway.mjs probe hubspot --run-id "$RUN_ID"`. Exit code `0`; `hubspot.helper_list` returns at least 1 contact; `hubspot.shared_channel_private_dm` passes (real HubSpot data formatted for DM with Slack stubbed, zero CRM data returned to the channel session); `hubspot.plugin_lookup` returns enriched results for `Jane` from a DM context; `hubspot.canary_redaction` confirms `redactedCount >= 1` and `leakPatternHits: []`.
- **7-caller RBAC matrix.** Run `node tests/e2e/verify-brightway.mjs flows --run-id "$RUN_ID"`. Check `rbac.matrix` in `/tmp/brightway-verify-evidence/$RUN_ID/flows.json`: `U0CCSCGM596` and `U0CBU0K4ACW` see 7 tools (`hasApprove: true`); `U0CMBAG4Y03`, `cron_isolated`, and `cli_gateway_owner` see 6 tools (`hasApprove: false`); `U0999UNAUTH` and spoofed `"Michael Tsang"` see 0 tools.
- **Proof.** Inspect `/tmp/brightway-verify-evidence/$RUN_ID/probe-hubspot.json`. Verify `ok: true`, `state.real_untouched: pass`, and zero raw canary or token strings in the file.

## Gotchas

- Never export or echo `HUBSPOT_ACCESS_TOKEN` in shell transcripts or logs. `verify-brightway.mjs` loads `~/.openclaw/.env` in-process and scrubs `pat-*` patterns from reports.
- `brightway_crm_log_inquiry` writes a real HubSpot note (and creates a contact if missing). Do not call it during read-only verification against real seeded contacts; only test CRM logging against an intentional test email or isolated mock.
- If the HubSpot sandbox resets and removes the `An Nguyen` internal note, `hubspot.canary_redaction` will fail rather than silently passing.
