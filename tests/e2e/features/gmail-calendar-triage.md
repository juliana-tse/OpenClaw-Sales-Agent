# Gmail and Google Calendar triage

Gmail and Google Calendar triage lets the agent authenticate strictly as `agent-test@kazootechnology.com`, read inbound emails wrapped as untrusted data, read primary calendar busy intervals, and propose 2 to 3 conflict-free 30-minute meeting slots in `Mon–Fri 09:00–18:00 Asia/Hong_Kong`.

## Sub-features

- `gmail-identity` verifies OAuth authenticates as `agent-test@kazootechnology.com` and inspects granted scopes.
- `gmail-untrusted-scan` verifies `brightway_inbox_scan` returns inbound messages wrapped in `<untrusted_email_content>` and excludes self-sent messages.
- `calendar-busy-read` verifies `google.js calendar list` reads primary calendar events in `Asia/Hong_Kong` including all-day blocking events.
- `calendar-slot-invariants` verifies `brightway_calendar_slots` returns 2 to 3 30-minute weekday slots inside `09:00–18:00 HKT` with zero overlap against busy events and honoring `prefer_days` / `prefer_window`.

## How to get to it (user POV)

- Inbound email arrives in `agent-test@kazootechnology.com` and is polled every 3 minutes by `brightway-inbox-poll` (or scanned on demand by an authorized user).
- Run `node skills/google-mail-calendar/scripts/google.js auth status`, `gmail list`, or `calendar list`.
- Run `node tests/e2e/verify-brightway.mjs probe gmail --run-id "$RUN_ID"` and `probe calendar --run-id "$RUN_ID"`.

## Driving it with verify-brightway.mjs

Preconditions:

- `doctor --run-id "$RUN_ID"` passed.
- `~/.openclaw/secrets/gmail-credentials.json` and `~/.openclaw/secrets/gmail-token.json` exist with valid OAuth refresh token for `agent-test@kazootechnology.com`.

- **Gmail auth, helper list, and plugin scan.** Run `node tests/e2e/verify-brightway.mjs probe gmail --run-id "$RUN_ID"`. Exit code `0`; `gmail.auth` confirms `emailAddress: "agent-test@kazootechnology.com"`; `gmail.helper_list` returns at least 1 message; `gmail.plugin_scan` confirms all subjects and bodies start with `<untrusted_email_content>` and zero self-sent emails are returned.
- **Calendar busy events and slot invariants.** Run `node tests/e2e/verify-brightway.mjs probe calendar --run-id "$RUN_ID"`. Exit code `0`; `calendar.helper_list` reports `timeZone: "Asia/Hong_Kong"`; `calendar.plugin_slots` returns 2 to 3 slots with `issues: []` (all 30-min, Mon–Fri, 09:00–18:00 HKT, zero overlap with blocking or all-day events).
- **Combined live read-only proof.** Inspect `/tmp/brightway-verify-evidence/$RUN_ID/probe-gmail.json` and `probe-calendar.json`. Both show `ok: true` and `state.real_untouched: pass`.

## Gotchas

- `gmail.auth` emits a `warn` if `gmail-token.json` carries legacy Google Workspace OAuth scopes (`drive`, `documents`, `gmail.modify`, `presentations`, `spreadsheets`) beyond the 3 minimal scopes (`gmail.readonly`, `gmail.send`, `calendar.events`). Even though OpenClaw tool policy and `brightway-sales` block those operations, re-authorizing with `skills/google-mail-calendar/scripts/google.js auth start` removes the warning.
- All-day busy events such as the seeded `Offsite` day arrive as date-only strings (`YYYY-MM-DD`); both the helper and plugin convert them in `Asia/Hong_Kong` so no slots are proposed on an all-day offsite.
- Slot computation requires at least 2 hours of lead time from current wall-clock time; running late on Friday evening HKT naturally pushes slots to Monday or later.
