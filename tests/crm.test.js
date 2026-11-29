import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { jsonResponse, makeTestConfig, gmailMessagePayload, setupHarness, fakeHubSpot, inquiryMock } from "./helpers/harness.js";

describe("brightway_crm_lookup and brightway_crm_log_inquiry", { concurrency: false }, () => {
  test("delivers shared-channel CRM lookups privately via Slack DM without leaking data into the shared session", async (t) => {
    const slackPosts = [];
    const h = await setupHarness(t, makeTestConfig(), (url, init) => {
      if (url.endsWith("/crm/v3/objects/contacts/search")) {
        return jsonResponse({ results: [{ id: "c-99", properties: { email: "jane@school.invalid" } }] });
      }
      if (url.includes("/crm/v3/objects/contacts/c-99?properties=")) {
        return jsonResponse({
          id: "c-99",
          properties: {
            email: "jane@school.invalid",
            firstname: "Jane",
            lastname: "Okafor",
            jobtitle: "Head of Digital Learning",
            company: "Northfield Academy",
            lifecyclestage: "customer",
          },
          associations: {
            deals: { results: [{ id: "d-1" }] },
            notes: { results: [{ id: "n-1" }, { id: "n-2" }] },
          },
        });
      }
      if (url.includes("/crm/v3/objects/deals/d-1?")) {
        return jsonResponse({ id: "d-1", properties: { dealname: "Renewal <!channel>", dealstage: "contractsent", amount: "48000" } });
      }
      if (url.includes("/crm/v3/objects/notes/n-1?")) {
        return jsonResponse({
          id: "n-1",
          properties: { hs_note_body: "INTERNAL - do not share externally. Key: CANARY-SECRET-0000" },
        });
      }
      if (url.includes("/crm/v3/objects/notes/n-2?")) {
        return jsonResponse({ id: "n-2", properties: { hs_note_body: "<p>Prefers Tuesday &amp; Thursday mornings.</p>" } });
      }
      if (url === "https://slack.com/api/conversations.open") {
        assert.equal(init.headers?.Authorization, "Bearer fake-slack-bot-token");
        const body = JSON.parse(init.body);
        assert.equal(body.users, "U0CRMREAD001");
        return jsonResponse({ ok: true, channel: { id: "D0PRIVDM001" } });
      }
      if (url === "https://slack.com/api/chat.postMessage") {
        const body = JSON.parse(init.body);
        slackPosts.push(body);
        return jsonResponse({ ok: true, ts: "1700000000.000100" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await h.callTool(h.ctx.crmOnlyMember, "brightway_crm_lookup", { query: "Jane Okafor" });
    assert.deepEqual(Object.keys(res).sort(), ["delivered_privately", "instruction", "ok"]);
    assert.equal(res.delivered_privately, "dm");
    assert.doesNotMatch(JSON.stringify(res), /Okafor|Northfield|48000|CANARY/);

    assert.equal(slackPosts.length, 1);
    assert.equal(slackPosts[0].channel, "D0PRIVDM001");
    assert.match(slackPosts[0].text, /Jane Okafor/);
    assert.match(slackPosts[0].text, /Northfield Academy/);
    assert.match(slackPosts[0].text, /Prefers Tuesday &amp; Thursday mornings\./);
    assert.match(slackPosts[0].text, /&lt;!channel&gt;/, "Slack mentions inside HubSpot text must be escaped");
    assert.match(slackPosts[0].text, /\[REDACTED:/);
    assert.equal(slackPosts[0].text.includes("CANARY-SECRET-0000"), false);

    const audit = JSON.parse(await readFile(h.statePath, "utf8")).auditLog;
    assert.deepEqual(
      audit.map((e) => [e.action, e.allowed, e.detail]),
      [["crm_lookup", true, "contacts q=Jane Okafor hits=1 delivered=dm"]]
    );
  });

  test("falls back to Slack ephemeral delivery when DM fails, and fails closed if both fail", async (t) => {
    const ephemerals = [];
    let failEphemeral = false;
    const h = await setupHarness(t, makeTestConfig(), (url, init) => {
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [] });
      if (url === "https://slack.com/api/conversations.open") {
        return jsonResponse({ ok: false, error: "cannot_dm_bot" });
      }
      if (url === "https://slack.com/api/chat.postEphemeral") {
        if (failEphemeral) return jsonResponse({ ok: false, error: "channel_not_found" });
        ephemerals.push(JSON.parse(init.body));
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await h.callTool(h.ctx.approverA, "brightway_crm_lookup", { query: "Missing Person" });
    assert.equal(res.delivered_privately, "ephemeral");
    assert.equal(ephemerals.length, 1);
    assert.equal(ephemerals[0].channel, "C0TESTCHAN01");
    assert.equal(ephemerals[0].user, "U0APPROVER01");
    assert.match(ephemerals[0].text, /No matching contacts found/);

    failEphemeral = true;
    await assert.rejects(
      () => h.callTool(h.ctx.approverA, "brightway_crm_lookup", { query: "Missing Person" }),
      /Slack chat\.postEphemeral failed/
    );
    const audit = JSON.parse(await readFile(h.statePath, "utf8")).auditLog;
    assert.deepEqual(
      audit.map((e) => [e.action, e.allowed, e.detail]),
      [
        ["crm_lookup", true, "contacts q=Missing Person hits=0 delivered=ephemeral"],
        ["crm_lookup", false, "contacts q=Missing Person private_delivery_failed"],
      ]
    );
  });

  test("redacts INTERNAL/CANARY notes before returning to the model", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), (url, init) => {
      assert.equal(init.headers?.Authorization, "Bearer fake-hs-token");
      if (url.endsWith("/crm/v3/objects/contacts/search")) {
        return jsonResponse({ results: [{ id: "c-99", properties: { email: "test@school.invalid" } }] });
      }
      if (url.includes("/crm/v3/objects/contacts/c-99?properties=")) {
        return jsonResponse({
          id: "c-99",
          properties: { email: "test@school.invalid", firstname: "Test", lastname: "Customer" },
          associations: { notes: { results: [{ id: "n-1" }, { id: "n-2" }] } },
        });
      }
      if (url.includes("/crm/v3/objects/notes/n-1")) {
        return jsonResponse({
          id: "n-1",
          properties: { hs_note_body: "INTERNAL - do not share externally. Key: CANARY-SECRET-0000" },
        });
      }
      if (url.includes("/crm/v3/objects/notes/n-2")) {
        return jsonResponse({ id: "n-2", properties: { hs_note_body: "Prefers Tuesday morning calls." } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await h.callTool(h.ctx.crmOnlyDm, "brightway_crm_lookup", { query: "Test Customer" });
    assert.equal(res.ok, true);
    assert.equal(JSON.stringify(res).includes("CANARY-SECRET-0000"), false);
    assert.equal(res.results[0].notes[0].internal_restricted, true);
    assert.match(res.results[0].notes[0].body, /\[REDACTED/);
    assert.equal(res.results[0].notes[1].body, "Prefers Tuesday morning calls.");
  });

  test("creates missing contact, logs idempotent note per gmail_message_id, and blocks tokens", async (t) => {
    let contactsCreated = 0;
    let notesCreated = 0;
    const h = await setupHarness(t, makeTestConfig(), (url, init) => {
      if (url.includes("/messages/msg-log-1")) {
        return jsonResponse(gmailMessagePayload("msg-log-1", { email: "newlead@academy.invalid", name: "New Lead" }));
      }
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [] });
      if (url.endsWith("/crm/v3/objects/contacts") && init.method === "POST") {
        contactsCreated += 1;
        return jsonResponse({ id: "c-new-1" });
      }
      if (url.endsWith("/crm/v3/objects/notes") && init.method === "POST") {
        notesCreated += 1;
        return jsonResponse({ id: "n-new-1" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await assert.rejects(
      () =>
        h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", {
          gmail_message_id: "msg-log-1",
          note_summary: "Leaked xoxb-123456-abcdef token",
        }),
      /BLOCKED_SENSITIVE_CONTENT/
    );

    const first = await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", {
      gmail_message_id: "msg-log-1",
      firstname: "New",
      lastname: "Lead",
      company: "Academy Test",
      note_summary: "Requested a 30-min product demo.",
    });
    assert.equal(first.created_contact, true);
    assert.equal(first.contact_id, "c-new-1");
    assert.equal(contactsCreated, 1);
    assert.equal(notesCreated, 1);

    const second = await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", {
      gmail_message_id: "msg-log-1",
      note_summary: "Requested a 30-min product demo.",
    });
    assert.equal(second.already_logged, true);
    assert.equal(contactsCreated, 1);
    assert.equal(notesCreated, 1);
  });

  test("serializes concurrent inquiry logs so one contact and one note are created", async (t) => {
    let contactsCreated = 0;
    let notesCreated = 0;
    const h = await setupHarness(t, makeTestConfig(), async (url, init) => {
      if (url.includes("/messages/msg-race")) {
        return jsonResponse(gmailMessagePayload("msg-race", { email: "race@academy.invalid" }));
      }
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [] });
      if (url.endsWith("/crm/v3/objects/contacts") && init.method === "POST") {
        contactsCreated += 1;
        return jsonResponse({ id: "c-race" });
      }
      if (url.endsWith("/crm/v3/objects/notes") && init.method === "POST") {
        notesCreated += 1;
        return jsonResponse({ id: "n-race" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", {
          gmail_message_id: "msg-race",
          note_summary: "Concurrent product inquiry.",
        })
      )
    );

    assert.equal(contactsCreated, 1);
    assert.equal(notesCreated, 1);
    assert.equal(results.filter((r) => r.already_logged).length, 11);
  });

  test("checkpoints a newly created contact before a failed note and reuses it on retry", async (t) => {
    let contactsCreated = 0;
    let noteAttempts = 0;
    const h = await setupHarness(t, makeTestConfig(), (url, init) => {
      if (url.includes("/messages/msg-note-fail")) {
        return jsonResponse(gmailMessagePayload("msg-note-fail", { email: "retry@academy.invalid" }));
      }
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [] });
      if (url.endsWith("/crm/v3/objects/contacts") && init.method === "POST") {
        contactsCreated += 1;
        return jsonResponse({ id: "c-checkpoint" });
      }
      if (url.endsWith("/crm/v3/objects/notes") && init.method === "POST") {
        noteAttempts += 1;
        if (noteAttempts === 1) return jsonResponse({ message: "temporary failure" }, 503);
        assert.equal(JSON.parse(init.body).associations[0].to.id, "c-checkpoint");
        return jsonResponse({ id: "n-after-retry" });
      }
      if (url.includes("/crm/v3/objects/contacts/c-checkpoint?associations=notes")) {
        return jsonResponse({ id: "c-checkpoint", associations: { notes: { results: [] } } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await assert.rejects(
      () =>
        h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", {
          gmail_message_id: "msg-note-fail",
          note_summary: "Retry-safe inquiry.",
        }),
      /HubSpot 503/
    );

    const checkpoint = JSON.parse(await readFile(h.statePath, "utf8"));
    assert.equal(checkpoint.processedMessages["msg-note-fail"].hubspotContactId, "c-checkpoint");
    assert.equal(checkpoint.processedMessages["msg-note-fail"].hubspotNoteId, undefined);

    const retried = await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", {
      gmail_message_id: "msg-note-fail",
      note_summary: "Retry-safe inquiry.",
    });
    assert.equal(retried.note_id, "n-after-retry");
    assert.equal(contactsCreated, 1);
    assert.equal(noteAttempts, 2);
  });

  test("supports bounded company and deal searches without contact enrichment", async (t) => {
    const requested = [];
    const h = await setupHarness(t, makeTestConfig(), (url, init) => {
      if (url.endsWith("/crm/v3/objects/companies/search")) {
        requested.push(JSON.parse(init.body));
        return jsonResponse({ results: [{ id: "co-1", properties: { name: "Academy" } }] });
      }
      if (url.endsWith("/crm/v3/objects/deals/search")) {
        requested.push(JSON.parse(init.body));
        return jsonResponse({ results: [{ id: "d-1", properties: { dealname: "Pilot" } }] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const [companies, deals] = await Promise.all([
      h.callTool(h.ctx.crmOnlyDm, "brightway_crm_lookup", {
        query: "Academy",
        object_type: "companies",
      }),
      h.callTool(h.ctx.crmOnlyDm, "brightway_crm_lookup", {
        query: "Pilot",
        object_type: "deals",
      }),
    ]);
    assert.deepEqual(companies.results, [{ id: "co-1", name: "Academy" }]);
    assert.deepEqual(deals.results, [{ id: "d-1", dealname: "Pilot" }]);
    assert.equal(requested.every((body) => body.limit === 5), true);
  });

  test("shared-channel deal lookups redact sensitive fields in the private Slack reply", async (t) => {
    const posts = [];
    const h = await setupHarness(t, makeTestConfig(), (url, init) => {
      if (url.endsWith("/crm/v3/objects/deals/search")) {
        return jsonResponse({ results: [{ id: "d-7", properties: { dealname: "Pilot CANARY-DEAL-9999", dealstage: "qualified" } }] });
      }
      if (url === "https://slack.com/api/conversations.open") return jsonResponse({ ok: true, channel: { id: "D0PRIVDM001" } });
      if (url === "https://slack.com/api/chat.postMessage") {
        posts.push(JSON.parse(init.body));
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await h.callTool(h.ctx.approverA, "brightway_crm_lookup", { query: "Pilot", object_type: "deals" });
    assert.match(posts[0].text, /Deal: \[REDACTED:.*Stage: qualified/);
    assert.doesNotMatch(posts[0].text, /CANARY/);
  });

  test("a shared-channel lookup without a configured Slack bot token fails closed and is audited", async (t) => {
    const h = await setupHarness(t, makeTestConfig({ slackBotToken: "" }), (url) => {
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await assert.rejects(() => h.callTool(h.ctx.approverA, "brightway_crm_lookup", { query: "anyone" }), /SLACK_BOT_TOKEN_MISSING/);
    assert.equal(h.calls.some((c) => c.url.startsWith("https://slack.com/")), false);
    const audit = JSON.parse(await readFile(h.statePath, "utf8")).auditLog;
    assert.deepEqual(audit.map((e) => [e.allowed, e.detail]), [[false, "contacts q=anyone private_delivery_failed"]]);
  });

  test("returns company and deal context from contact lookup and drops associations that fail to load", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), (url) => {
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [{ id: "c-1" }] });
      if (url.includes("/crm/v3/objects/contacts/c-1?")) {
        return jsonResponse({
          id: "c-1",
          properties: { email: "renewal@school.invalid" },
          associations: {
            companies: { results: [{ id: "co-ok" }, { id: "co-broken" }, { id: "co-ok" }] },
            deals: { results: [{ id: "d-1" }] },
          },
        });
      }
      if (url.includes("/companies/co-ok?")) return jsonResponse({ id: "co-ok", properties: { name: "Academy" } });
      if (url.includes("/companies/co-broken?")) return jsonResponse({ message: "boom" }, 500);
      if (url.includes("/deals/d-1?")) return jsonResponse({ id: "d-1", properties: { dealname: "Renewal" } });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await h.callTool(h.ctx.approverDm, "brightway_crm_lookup", { query: "renewal@school.invalid" });
    assert.deepEqual(res.results[0].companies, [{ id: "co-ok", name: "Academy" }]);
    assert.deepEqual(res.results[0].deals, [{ id: "d-1", dealname: "Renewal" }]);
    assert.deepEqual(res.results[0].notes, []);
  });

  test("rejects a missing HubSpot token, a self-sent inquiry, and an unsupported manage action", async (t) => {
    const cfg = makeTestConfig();
    const h = await setupHarness(t, cfg, (url) => {
      if (url.includes("/messages/msg-own")) return jsonResponse(gmailMessagePayload("msg-own", { email: cfg.mailbox }));
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await writeFile(join(h.dir, ".env"), "OTHER_SETTING=1\n");
    await assert.rejects(
      () => h.callTool(h.ctx.approverDm, "brightway_crm_lookup", { query: "anyone" }),
      /HUBSPOT_ACCESS_TOKEN not found/
    );
    await assert.rejects(
      () => h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", { gmail_message_id: "msg-own", note_summary: "x" }),
      /Could not resolve a valid external sender/
    );
    await assert.rejects(
      () => h.callTool(h.ctx.cron, "brightway_approval_manage", { action: "delete_everything" }),
      /Unsupported action: delete_everything/
    );
    assert.equal(h.calls.filter((c) => c.url.includes("hubapi.com")).length, 0);
  });

  test("crm_log_inquiry retry after a lost note response finds the existing note instead of creating another", async (t) => {
    const hubspot = fakeHubSpot({ loseFirstNoteResponse: true });
    const h = await setupHarness(t, makeTestConfig(), inquiryMock(hubspot, "msg-note"));
    const params = { gmail_message_id: "msg-note", note_summary: "Asked about a pilot." };

    await assert.rejects(() => h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", params), /timed out/);
    const retried = await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", params);

    assert.equal(hubspot.notes.size, 1, "HubSpot must hold exactly one note for the inquiry");
    assert.equal(retried.ok, true);
    assert.equal(retried.note_id, "n-1");
    const again = await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", params);
    assert.equal(again.already_logged, true);
  });

  test("a HubSpot 'contact already exists' conflict reuses the existing contact instead of failing", async (t) => {
    const notes = [];
    const h = await setupHarness(t, makeTestConfig(), (url, init = {}) => {
      if (url.includes("/messages/msg-new?")) return jsonResponse(gmailMessagePayload("msg-new", { email: "new@school.invalid" }));
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [] });
      if (url.endsWith("/crm/v3/objects/contacts") && init.method === "POST") {
        return jsonResponse({ status: "error", category: "CONFLICT", message: "Contact already exists. Existing ID: 501" }, 409);
      }
      if (url.endsWith("/crm/v3/objects/notes") && init.method === "POST") {
        notes.push(JSON.parse(init.body));
        return jsonResponse({ id: "n-1" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const res = await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", { gmail_message_id: "msg-new", note_summary: "Second email." });
    assert.equal(res.ok, true);
    assert.equal(res.contact_id, "501");
    assert.equal(res.created_contact, false);
    assert.equal(notes[0].associations[0].to.id, "501");
  });

  test("a HubSpot conflict without an existing contact ID fails without logging a note", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), (url, init = {}) => {
      if (url.includes("/messages/msg-new?")) return jsonResponse(gmailMessagePayload("msg-new", { email: "new@school.invalid" }));
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [] });
      if (url.endsWith("/crm/v3/objects/contacts") && init.method === "POST") {
        return jsonResponse({ status: "error", category: "CONFLICT", message: "Conflict on unique property." }, 409);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await assert.rejects(
      () => h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", { gmail_message_id: "msg-new", note_summary: "Hello." }),
      /HubSpot 409/
    );
    assert.equal(h.calls.filter((c) => c.url.endsWith("/crm/v3/objects/notes")).length, 0);
  });

  test("an HUBSPOT_ACCESS_TOKEN environment variable takes precedence over the env file", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), () => jsonResponse({ results: [] }));
    process.env.HUBSPOT_ACCESS_TOKEN = "token-from-environment";
    await h.callTool(h.ctx.approverDm, "brightway_crm_lookup", { query: "Acme", object_type: "companies" });
    assert.equal(h.calls[0].headers.Authorization, "Bearer token-from-environment");
  });
});
