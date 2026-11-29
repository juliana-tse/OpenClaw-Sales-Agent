# Brightway Academy Sales Agent notes

## Architecture and key decisions

All external actions run through one local, zero-dependency OpenClaw plugin (`plugins/brightway-sales/`: entry `index.js`, one module per tool in `src/tools/`, access rules in `src/access.js`, leak guard in `src/guards.js`) exposing seven scoped tools: `brightway_inbox_scan`, `brightway_calendar_slots`, `brightway_crm_lookup`, `brightway_crm_log_inquiry`, `brightway_create_approval`, `brightway_approve_and_send`, and `brightway_approval_manage`. Putting business invariants in plugin code rather than prompts alone enforces RBAC, recipient pinning, slot bounds, and leak redaction even if the model sees hostile input.

- **Gmail polling plus Slack Socket Mode.** Slack uses outbound Socket Mode with zero open inbound ports. Gmail has no WebSocket API, and Gmail Pub/Sub push requires exposing an inbound HTTPS webhook. An isolated OpenClaw cron job (`brightway-inbox-poll`) polls every 3 minutes, excludes `brightway_approve_and_send`, and returns `NO_REPLY` when nothing is new.
- **Concrete 30-minute HKT slots.** `brightway_calendar_slots` proposes two or three concrete 30-minute slots in `Mon-Fri 09:00-18:00 Asia/Hong_Kong` with a 2-hour minimum lead time, excluding busy and all-day events and scoring stated day or morning/afternoon preferences. Concrete slots let the approver pick `slot 1|2|3` unambiguously so the booked invite matches what was promised.
- **24-hour silence timeout.** Pending requests expire after 24 hours (`approvalTimeoutHours: 24`). That covers Hong Kong business hours plus next-morning review without holding stale calendar slots open for days. The 3-minute cron calls `expire_stale`, marks timed-out requests `expired`, sends nothing, creates no event, and posts a short expiry notice in `#sales-agent`.

## Model choice

I chose `xai/grok-4.7`. It follows strict refusal and untrusted-data boundaries reliably, produces accurate structured tool calls across multi-step triage, responds fast enough for interactive Slack turns, and stays inexpensive over 48 hours of 3-minute polling.

## ClawHub plugins evaluated

- **`tangleclaw-google-oauth` and `openclaw-google-workspace` (rejected).** Both requested broad Google Workspace scopes (`drive`, `documents`, `spreadsheets`, `presentations`, `gmail.modify`) and exposed destructive or unnecessary surfaces. I removed them and replaced them with the local zero-dependency `brightway-sales` plugin and `skills/google-mail-calendar/scripts/google.js` so every line touching OAuth tokens is inspectable in this repo.
- **`slack` (`npm:@openclaw/slack`) and `xai` (enabled).** `slack` is the official OpenClaw Slack channel plugin and `xai` is the bundled OpenClaw provider plugin required for Socket Mode and model inference. No third-party ClawHub skills are installed.

## Threats defended and threats out of scope

**Defended in code and config:**
- **Email prompt injection:** Subjects, bodies, and `From` display names are wrapped in `<untrusted_email_content>` and stripped of Slack mention/control characters before staging.
- **Recipient and header hijacking:** Outbound replies are bound strictly to the live Gmail `From` header of `gmail_message_id`, re-verified before send (`SECURITY_BLOCK` on mismatch), and stripped of CRLF headers. No arbitrary `To`, `CC`, or `BCC` parameter exists.
- **Slack display-name spoofing and unauthorized CRM access:** RBAC binds to OpenClaw-stamped Slack Member IDs at both tool registration and execution. Unauthorized users see zero `brightway_*` tools; CRM-only users, cron, and local CLI never see `brightway_approve_and_send`.
- **CRM leakage through the shared channel:** every `#sales-agent` message shares one OpenClaw session, and the posted replies are readable by unauthorized members in the channel. Meanwhile, the preconfigured Slack app has its Messages tab set to read-only so users cannot initiate inbound DMs to the bot. When an authorized Member ID queries `brightway_crm_lookup` from `#sales-agent`, the plugin therefore formats the redacted HubSpot summary and delivers it privately via bot-initiated Slack DM (`conversations.open` + `chat.postMessage`, falling back to `chat.postEphemeral`), returning zero CRM data and zero match counts to the shared channel session. The channel reply only confirms private delivery.
- **Skipped CRM logging:** `brightway_create_approval` refuses (`CRM_NOT_LOGGED`) until `brightway_crm_log_inquiry` has logged the same Gmail message, so the model cannot stage a reply without the HubSpot note.
- **Slack tool abuse:** the `message` tool (Slack read, edit, delete, member lookup) and all session tools are denied, so nobody in the channel can get the bot to edit or delete approval cards, read history, or look up members' emails. Normal replies still post automatically.
- **Internal note and secret exfiltration:** `brightway_crm_lookup` redacts `INTERNAL - do not share`, `CANARY-*`, and credential patterns in code before returning to the model. Draft staging, CRM logging, and outbound send block those patterns again.
- **Calendar injection and cross-session leakage:** `brightway_calendar_slots` reads only timestamps, status, transparency, and eventType, never titles or descriptions. `session-memory` and `Memory Dreaming Promotion` are disabled.
- **Host privilege escalation:** Gateway binds only to `127.0.0.1:18789`. Shell `exec`, elevated tools, web fetch/search, file writes, and cross-context messaging are denied; `tools.fs.workspaceOnly` is enabled; secrets use `0700`/`0600` permissions.

**Not defended or known gaps:**
- A compromised approver Slack account (`U0CCSCGM596` or `U0CBU0K4ACW`) can legitimately approve outbound sends.
- Before adding private DM delivery for channel CRM lookups, a test CRM question from my own authorized account in `#sales-agent` was answered in the channel (one contact's role, school, and renewal deal stage; no amounts or internal notes). I left that message in place because channel history is part of the submission.
- The first triage run logged all seven seeded inquiries in HubSpot, but an earlier plugin build did not record the note IDs for REQ-001, 003, 005, 006, and 007 in local state. HubSpot is correct; local state is incomplete for those five. The `CRM_NOT_LOGGED` guard now requires the recorded note ID before staging.
- Unauthorized members' channel messages still reach the model as history when an approver later mentions the bot. Approvals must therefore name a `REQ-XXX` in the approver's own message; a bare "go ahead" gets a clarifying question.
- Semantic social engineering that passes an approver's manual review without triggering leak patterns relies on the human in the loop.
- The existing OAuth refresh token on this VM still carries five legacy Google Workspace scopes from an earlier consent step. Plugin code and OpenClaw tool policy block those scopes, and a fresh consent click via `skills/google-mail-calendar/scripts/google.js auth start` shrinks the token to three scopes.

## Production hardening and time cuts

Before giving this to a real sales team, I would replace the broad HubSpot Service Key with a minimum-scope private app, re-consent Google OAuth to three scopes only, move `~/.openclaw/state/brightway-sales-state.json` to SQLite or Postgres with atomic locking for concurrent approvals, add signed Slack Block Kit Approve/Reject buttons, and ship audit logs plus failure alerts to an ops channel.

Cut for time: Slack interactive Block Kit buttons (replaced with explicit `approve REQ-XXX` and `reject REQ-XXX` commands), Slack thread-pinned replies for approval cards, and an automated Slack-user E2E harness.

## Time spent

Roughly 6 to 7 active hours across two days (environment setup, OAuth consent, local plugin and RBAC implementation, unit tests, hardening, and runbook/documentation), using AI coding agents throughout.
