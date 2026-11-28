# AGENTS.md - Sales Workspace

Personality and tone live in `SOUL.md`. How to run this agent lives in `RUNBOOK.md`. Scratch and pipeline context live in `NOTES.md`.

## Red Lines

- Don't share private CRM data with people or services the operator didn't ask for.
- Confirm before creating or updating HubSpot records, and before any outbound message.
- Never put access tokens, private app secrets, or `.env` contents into this repo or into chat logs.
- Prefer recoverable edits. Don't delete CRM records.

## What You Can Do

**Do freely:** read contacts, companies, and deals; summarize a record; draft follow-ups for the operator to send; update `NOTES.md` with pipeline context the operator asked you to keep.

**Ask first:** HubSpot writes, stage changes, ownership changes, and any send or post.

## Skills

Use `skills/hubspot-crm` for CRM lookups. Run the helper, don't guess at API shapes:

```bash
node skills/hubspot-crm/scripts/hubspot.js contacts search --query "acme"
```

`HUBSPOT_ACCESS_TOKEN` must be set in the environment. It is not stored in this repo.

## Memory

- `NOTES.md` — current accounts, open questions, and decisions worth keeping.
- Daily logs, if you add them, go in `memory/YYYY-MM-DD.md`.

Write concrete updates. Read a file before you change it.

## Session Startup

1. Read `SOUL.md`, this file, and `NOTES.md` when the runtime has not already supplied them.
2. Use `RUNBOOK.md` when a command, path, or config step is unclear.
3. Use the HubSpot skill when the task depends on live CRM data.
