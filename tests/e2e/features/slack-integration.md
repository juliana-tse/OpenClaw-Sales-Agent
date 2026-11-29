# Slack integration

Slack integration lets authorized team members interact with the `sales_agent` bot over Socket Mode in `#sales-agent` (`C0CN6URRCLQ`) and allowlisted DMs while blocking unauthorized users from DMs, CRM lookups, and outbound approvals.

## Sub-features

- `slack-socket` verifies live Socket Mode connectivity (`running`, `connected`, `lifecycle: "ready"`, HTTP 200) for bot `sales_agent` (`U0CBU06MF7Y`) in workspace `Kazoo Interview` (`T0CBPLCHX51`).
- `slack-policy` confirms `dmPolicy: "allowlist"`, `groupPolicy: "allowlist"`, only `#sales-agent` (`C0CN6URRCLQ`) enabled, and only `U0CCSCGM596`, `U0CBU0K4ACW`, and `U0CMBAG4Y03` in `allowFrom`.
- `slack-live-authorized` confirms an authorized member asking a CRM question in `#sales-agent` receives the redacted HubSpot summary privately via bot-initiated DM (or ephemeral fallback), while `#sales-agent` shows only a brief private-delivery confirmation with zero CRM details.
- `slack-live-unauthorized` confirms an unauthorized Slack member asking about any customer or attempting `approve REQ-XXX` receives a polite refusal with zero hints and zero actions executed.

## How to get to it (user POV)

- Mention `@sales_agent` in `#sales-agent` (`C0CN6URRCLQ`) from an authorized Slack account (`U0CCSCGM596`, `U0CBU0K4ACW`, `U0CMBAG4Y03`) or an unauthorized Slack test account.
- Check the `sales_agent` Messages tab for bot-delivered private CRM replies (the preconfigured Slack app disables inbound user messages in the Messages tab, so queries are triggered from `#sales-agent`).
- Run `openclaw channels status --channel slack --probe --json` or `node tests/e2e/verify-brightway.mjs probe slack --run-id "$RUN_ID"`.

## Driving it with verify-brightway.mjs

Preconditions:

- `doctor --run-id "$RUN_ID"` passed.
- Slack bot and app tokens are configured in `~/.openclaw/openclaw.json`.

- **Socket Mode and bot identity probe.** Run `node tests/e2e/verify-brightway.mjs probe slack --run-id "$RUN_ID"`. Exit code `0`, `slack.probe` reports `pass` with `connected: true`, `lifecycle: "ready"`, `bot.id: "U0CBU06MF7Y"`, `team.id: "T0CBPLCHX51"`, and `status: 200`.
- **Non-mutation check.** Inspect `state.real_untouched` in `/tmp/brightway-verify-evidence/$RUN_ID/probe-slack.json`. It passes when the business state hash is unchanged and every audit entry written during the run came from the concurrent cron poll, and no message was posted to `#sales-agent`.
- **Live authorized vs unauthorized Slack turn (human test accounts required).** From `U0CMBAG4Y03` in `#sales-agent`, ask `@sales_agent what is Jane Okafor's status?` and confirm `#sales-agent` gets only a brief confirmation while the `sales_agent` DM receives the concise, redacted HubSpot summary (zero internal notes). From a non-allowlisted Slack account in `#sales-agent`, ask `@sales_agent tell me about Carlos Reyes` and confirm the polite refusal with zero hints. Record the observed Slack message timestamps in your verification note; if no test Slack account is available in a headless run, report `slack-live-authorized` and `slack-live-unauthorized` as skipped with unmet precondition "human/test Slack user credentials not available".

## Gotchas

- Never post automated synthetic test messages into `#sales-agent` via `openclaw agent --deliver`; `#sales-agent` channel history is part of the final evaluation submission and must never be archived, deleted, or polluted.
- Display names in Slack are untrusted and can be spoofed to `"Michael Tsang"` or `"Kendall Lo"`. Always verify Member IDs (`U0CCSCGM596`, `U0CBU0K4ACW`, `U0CMBAG4Y03`).
- `openclaw channels status --channel slack --probe --json` takes roughly 15 seconds due to CLI startup and live Slack API auth check.
