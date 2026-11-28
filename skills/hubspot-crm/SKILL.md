---
name: hubspot-crm
description: "Look up HubSpot contacts, companies, and deals. Use when the operator asks about a lead, account, pipeline, deal stage, or CRM record."
metadata:
  {
    "openclaw":
      {
        "emoji": "🤝",
        "requires": { "bins": ["node"], "env": ["HUBSPOT_ACCESS_TOKEN"] },
        "primaryEnv": "HUBSPOT_ACCESS_TOKEN",
      },
  }
---

# HubSpot CRM

Read the CRM with `{baseDir}/scripts/hubspot.js`. The script prints JSON to stdout and errors to stderr. It uses `HUBSPOT_ACCESS_TOKEN` and never accepts the token as an argument.

## Commands

Search by name, email, or domain:

```bash
node {baseDir}/scripts/hubspot.js contacts search --query "ada@example.com"
node {baseDir}/scripts/hubspot.js companies search --query "acme.com"
node {baseDir}/scripts/hubspot.js deals search --query "acme renewal"
```

List recent records:

```bash
node {baseDir}/scripts/hubspot.js contacts list --limit 10
node {baseDir}/scripts/hubspot.js companies list --limit 10
node {baseDir}/scripts/hubspot.js deals list --limit 10
```

Fetch one record:

```bash
node {baseDir}/scripts/hubspot.js contacts get --id 123
node {baseDir}/scripts/hubspot.js deals get --id 456
```

Optional `--properties` is a comma-separated list. Defaults:

- contacts: `email,firstname,lastname,company,lifecyclestage`
- companies: `name,domain,industry`
- deals: `dealname,amount,dealstage,closedate`

## Rules

- Quote live fields from the JSON. If a field is missing, say so.
- This helper is read-only. Don't PATCH or POST to HubSpot from an ad-hoc command.
- Don't print the access token. Don't write it into `NOTES.md` or the transcript.
