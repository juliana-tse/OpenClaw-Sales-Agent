# RUNBOOK.md

How to point OpenClaw at this sales workspace and talk to HubSpot.

## Layout

```
SOUL.md                         persona
AGENTS.md                       workspace rules
RUNBOOK.md                      this file
NOTES.md                        pipeline scratch
config/openclaw.example.json    config template, no secrets
skills/hubspot-crm/             CRM skill and helper script
```

## Configure

1. Copy the example config and set `agents.entries.sales-agent.workspace` to this repo:

   ```bash
   cp config/openclaw.example.json config/openclaw.json
   ```

   `config/openclaw.json` is gitignored. Don't commit it.

2. Export a HubSpot private-app token. The token needs read scope for contacts, companies, and deals. Add write scopes only when you want the agent to update records.

   ```bash
   export HUBSPOT_ACCESS_TOKEN="paste-token-here"
   ```

3. Check the helper against a known contact:

   ```bash
   node skills/hubspot-crm/scripts/hubspot.js contacts search --query "acme"
   ```

   A JSON result with `results` means auth and the network path are good. `HUBSPOT_ACCESS_TOKEN is not set` means the env var is missing. `HubSpot 401` means the token is wrong or expired.

## Run the agent

From a machine with the OpenClaw CLI, start a turn against this workspace:

```bash
openclaw agent --agent sales-agent --message "summarize open deals"
```

The agent should read `SOUL.md` and `AGENTS.md` from this workspace and call the HubSpot skill for live records.

## When something fails

| Symptom | Check |
| --- | --- |
| Skill not listed | `SKILL.md` name is `hubspot-crm` and the file is under `skills/hubspot-crm/` |
| Empty or stale CRM answers | Token scopes, and that the query matches a real email, name, or domain |
| Agent ignores workspace rules | Gateway `agents.entries.sales-agent.workspace` points at this repo, then start a new session |
