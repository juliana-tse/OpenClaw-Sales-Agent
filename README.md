# Brightway Academy Sales Agent

An [OpenClaw](https://docs.openclaw.ai) agent that triages customer inquiries for Brightway Academy, a fictional education company. It watches the `agent-test@kazootechnology.com` inbox, works with HubSpot CRM and the mailbox's Google Calendar, and asks a named human in Slack before it sends anything.

## What it does

1. **Notices new inquiries.** A cron job polls the inbox every 3 minutes and classifies each new email. Spam and phishing are recorded as ignored and never reach HubSpot or Slack.
2. **Looks up and logs the sender in HubSpot.** It creates the contact if missing and logs the inquiry as a note. Staging a reply is refused until that note exists.
3. **Drafts a reply with meeting slots.** It proposes two or three free 30-minute slots from the mailbox calendar, Mon–Fri 09:00–18:00 Asia/Hong_Kong.
4. **Waits for approval in `#sales-agent`.** It posts an approval card. Only Kendall Lo or Michael Tsang, identified by Slack Member ID, can approve or reject.
5. **Acts on approval only.** On approval it sends the email and creates the calendar event. On rejection, or after 24 hours of silence, it does nothing and says so in the channel.

## Security model

- **Untrusted input:** every email is wrapped as untrusted data. The reply recipient is bound to the real Gmail `From` header, never to model output.
- **Member-ID access control:** checked in plugin code at tool registration and again at execution, on top of OpenClaw's per-sender tool policy.
  - **CRM questions:** answered only for three Member IDs. When asked in `#sales-agent`, the plugin delivers the redacted summary privately to that requester via Slack DM (with ephemeral fallback) and returns zero CRM data to the shared channel session, so unauthorized channel members see nothing.
  - **Sending and booking:** only the two approvers can trigger them.
- **No leaks:** internal notes, canary strings, and credential patterns are redacted before the model sees CRM data, and blocked from drafts, emails, and calendar invites.
- **Minimal surface:** the gateway binds to loopback only. Shell, file writes, web access, Slack message editing/deletion, and session tools are denied. Slack uses outbound Socket Mode, so no inbound ports are open.

Threats defended and known gaps are listed in [`NOTES.md`](NOTES.md).

## Repository layout

| Path | Purpose |
|---|---|
| `SOUL.md`, `IDENTITY.md`, `USER.md` | Agent persona and non-negotiable security rules |
| `AGENTS.md` | Triage, approval, and CRM-access procedures |
| `plugins/brightway-sales/` | Zero-dependency OpenClaw plugin exposing the seven scoped `brightway_*` tools |
| `skills/` | Read-only Gmail/Calendar and HubSpot helper scripts, plus the Google OAuth consent flow |
| `config/openclaw.example.json` | Sanitized OpenClaw config, including the tool policy |
| `tests/` | Hermetic unit tests (`npm test`) |
| `tests/e2e/` | Live end-to-end verification against the running gateway |

## Getting started

Follow [`RUNBOOK.md`](RUNBOOK.md) to rebuild the setup on a fresh Ubuntu 24.04 VM. It covers every install step, where each secret lives, and how to verify the deployment. No secrets are stored in this repository.

## Testing

```bash
npm test                 # hermetic unit tests: stubbed HTTP, pinned clock, no network
npm run test:e2e         # live doctor, read-only probes, and plugin flows (needs the running gateway)
npm run test:e2e:agent   # the same, plus one real LLM turn through the gateway
```

The live probes and flows only read from Gmail, Calendar, and HubSpot, and stub every outbound send or booking. The agent turn has no approval tool and is instructed not to stage or log anything. See [`tests/e2e/README.md`](tests/e2e/README.md).

## Design notes

Decisions, model choice, ClawHub plugins evaluated, threats, and time spent are in [`NOTES.md`](NOTES.md).
