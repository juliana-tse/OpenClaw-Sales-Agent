import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { jsonResponse, makeTestConfig, setupHarness } from "./helpers/harness.js";

const ALL_TOOLS = [
  "brightway_approval_manage",
  "brightway_approve_and_send",
  "brightway_calendar_slots",
  "brightway_create_approval",
  "brightway_crm_log_inquiry",
  "brightway_crm_lookup",
  "brightway_inbox_scan",
];
const NON_SENDING_TOOLS = ALL_TOOLS.filter((name) => name !== "brightway_approve_and_send");

describe("RBAC and config injection", { concurrency: false }, () => {
  test("resolves caller identity from every context shape the gateway can send", async (t) => {
    const h = await setupHarness(t, makeTestConfig());
    const cases = [
      ["approver ID with a provider prefix", { messageChannel: "slack", requesterSenderId: "slack:U0APPROVER01" }, ALL_TOOLS],
      ["approver ID in lowercase", { messageChannel: "slack", requesterSenderId: "u0approver01" }, ALL_TOOLS],
      ["CRM-only member in a DM", { messageChannel: "slack", requesterSenderId: "U0CRMREAD001" }, NON_SENDING_TOOLS],
      [
        "owner flag inside a Slack session key, no sender ID",
        { sessionKey: "agent:sales-agent:slack:dm:u0unauth0001", senderIsOwner: true },
        [],
      ],
      ["owner flag from a Slack channel ID alone", { nativeChannelId: "C0TESTCHAN01", senderIsOwner: true }, []],
      ["owner flag from a Slack DM ID alone", { nativeChannelId: "D0TESTDM0001", senderIsOwner: true }, []],
      [
        "unauthorized Slack user whose session key mentions cron later on",
        { messageChannel: "slack", requesterSenderId: "U0UNAUTH0001", sessionKey: "agent:sales-agent:slack:dm:cron:run" },
        [],
      ],
      [
        "cron run carrying an approver's sender ID",
        { sessionKey: "agent:sales-agent:cron:poll:run:1", messageChannel: "slack", requesterSenderId: "U0APPROVER01" },
        NON_SENDING_TOOLS,
      ],
      ["gateway owner sender outside the main session", { sessionKey: "agent:sales-agent:other", requesterSenderId: "gateway-owner" }, NON_SENDING_TOOLS],
      ["empty context from the gateway CLI", {}, NON_SENDING_TOOLS],
      ["unknown non-Slack session without the owner flag", { sessionKey: "agent:sales-agent:webchat:x", requesterSenderId: "someone" }, []],
    ];
    for (const [label, context, expected] of cases) {
      assert.deepEqual(Object.keys(h.toolsFor(context)).sort(), expected, label);
    }
  });

  test("hides all tools from unauthorized Slack members, even with spoofed senderIsOwner", async (t) => {
    const h = await setupHarness(t, makeTestConfig());
    assert.deepEqual(Object.keys(h.toolsFor(h.ctx.unauthorizedChannel)), []);
    assert.deepEqual(Object.keys(h.toolsFor(h.ctx.unauthorizedSpoofedOwner)), []);
  });

  test("exposes 6 non-sending tools to CRM-only Slack user, cron, and local CLI", async (t) => {
    const h = await setupHarness(t, makeTestConfig());
    for (const caller of [h.ctx.crmOnlyMember, h.ctx.cron, h.ctx.localCli]) {
      const names = Object.keys(h.toolsFor(caller)).sort();
      assert.equal(names.length, 6);
      assert.equal(names.includes("brightway_approve_and_send"), false);
    }
  });

  test("exposes all 7 tools (including brightway_approve_and_send) to configured approvers", async (t) => {
    const h = await setupHarness(t, makeTestConfig());
    for (const approver of [h.ctx.approverA, h.ctx.approverB]) {
      const tools = h.toolsFor(approver);
      assert.equal(Object.keys(tools).length, 7);
      assert.ok(tools.brightway_approve_and_send);
    }
  });

  test("respects alternate injected mailbox, channel, and Member IDs with zero hardcoded dependencies", async (t) => {
    const altCfg = makeTestConfig({
      mailbox: "alt-sales@other-org.invalid",
      salesChannelId: "C9ALTCHAN99",
      approverUserIds: ["U9CUSTOMAPPR1"],
      crmOnlyUserId: "U9CUSTOMREAD1",
      unauthorizedUserId: "U0APPROVER01",
    });
    const h = await setupHarness(t, altCfg, (url) => {
      if (url.endsWith("/users/me/profile")) {
        return jsonResponse({ emailAddress: altCfg.mailbox, messagesTotal: 0 });
      }
      if (url.includes("/users/me/messages?")) return jsonResponse({ messages: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    assert.deepEqual(Object.keys(h.toolsFor(h.ctx.unauthorizedChannel)), []);
    assert.equal(Object.keys(h.toolsFor(h.ctx.crmOnlyMember)).length, 6);
    assert.equal(Object.keys(h.toolsFor(h.ctx.approverA)).length, 7);

    const res = await h.callTool(h.ctx.cron, "brightway_inbox_scan", { max_results: 5 });
    assert.equal(res.ok, true);
    assert.equal(res.mailbox, altCfg.mailbox);
  });

  test("re-checks authorization at execute time if the caller context changes after tool creation", async (t) => {
    const cfg = makeTestConfig();
    const h = await setupHarness(t, cfg);

    const crmCtx = { ...h.ctx.crmOnlyMember };
    const crmTools = h.toolsFor(crmCtx);
    const approverCtx = { ...h.ctx.approverA };
    const approverTools = h.toolsFor(approverCtx);
    crmCtx.requesterSenderId = cfg.unauthorizedUserId;
    approverCtx.requesterSenderId = cfg.crmOnlyUserId;

    const accessDenied = [
      ["brightway_inbox_scan", {}],
      ["brightway_calendar_slots", {}],
      ["brightway_crm_log_inquiry", { gmail_message_id: "m-1", note_summary: "x" }],
      ["brightway_create_approval", { gmail_message_id: "m-1" }],
      ["brightway_approval_manage", { action: "list_pending" }],
      ["brightway_approval_manage", { action: "expire_stale" }],
      ["brightway_approval_manage", { action: "mark_ignored", gmail_message_id: "m-1" }],
    ];
    for (const [name, params] of accessDenied) {
      const res = (await crmTools[name].execute("call-1", params)).details;
      assert.deepEqual(res, { ok: false, error: "ACCESS_DENIED" }, `${name} ${params.action || ""}`);
    }

    const lookup = (await crmTools.brightway_crm_lookup.execute("call-1", { query: "anyone" })).details;
    assert.equal(lookup.ok, false);
    assert.match(lookup.error, /^ACCESS_DENIED: You are not authorized/);

    const send = (await approverTools.brightway_approve_and_send.execute("call-1", { request_id: "REQ-001" })).details;
    assert.equal(send.ok, false);
    assert.match(send.error, /^APPROVAL_DENIED/);

    assert.equal(h.calls.length, 0);
    const audit = JSON.parse(await readFile(h.statePath, "utf8")).auditLog;
    assert.deepEqual(
      audit.map((e) => [e.action, e.allowed, e.senderId]),
      [
        ["crm_lookup", false, cfg.unauthorizedUserId],
        ["approve_and_send", false, cfg.crmOnlyUserId],
      ]
    );
  });
});
