import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  decodeMime,
  jsonResponse,
  nextWeekdayIsoDate,
  nextWeekendIsoDate,
  hktSlot,
  makeTestConfig,
  gmailMessagePayload,
  setupHarness,
  standardMock,
  fakeHubSpot,
  inquiryMock,
  flowMock,
} from "./helpers/harness.js";

const tuesday = nextWeekdayIsoDate(2);
const saturday = nextWeekendIsoDate();
const validSlot = hktSlot(tuesday, "14:00", "14:30");
const clarificationDraft = (gmailMessageId) => ({
  gmail_message_id: gmailMessageId,
  category: "clarification_needed",
  inquiry_summary: "Short question.",
  draft_subject: "Re: Question",
  draft_body: "Could you share more details?",
  create_calendar_event: false,
});
const stageApproval = async (h, id, extra = {}) => {
  await h.markCrmLogged(id);
  return h.callTool(h.ctx.cron, "brightway_create_approval", {
    gmail_message_id: id,
    category: "new_sales_inquiry",
    inquiry_summary: "Pilot call.",
    draft_subject: "Re: Pilot",
    draft_body: "Thanks for reaching out.",
    create_calendar_event: false,
    ...extra,
  });
};
const sendCalls = (h) => h.calls.filter((c) => c.url.endsWith("/messages/send"));

describe("brightway_create_approval", { concurrency: false }, () => {
  test("blocks canary and credential patterns in staged drafts", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-1": gmailMessagePayload("msg-1", { email: "buyer@school.invalid" }) })
    );

    await assert.rejects(
      () =>
        h.callTool(h.ctx.cron, "brightway_create_approval", {
          gmail_message_id: "msg-1",
          category: "new_sales_inquiry",
          inquiry_summary: "Asked for pricing.",
          draft_subject: "Re: Pilot",
          draft_body: "Internal key CANARY-999999",
          proposed_slots: [validSlot],
          create_calendar_event: true,
        }),
      /BLOCKED_SENSITIVE_CONTENT/
    );
  });

  test("blocks every restricted token format and lets look-alike prose through", async (t) => {
    const restricted = [
      "CANARY-ABC-123",
      "INTERNAL - do not share",
      "kiwikids_api",
      "xoxb-1234-abcd",
      "pat-na1-abcdef-1234",
      "GOCSPX-abc_DEF-123",
      "xai-ABCDEFGHIJKL1234",
      "ya29.a0AfH6SMB",
      "1//0gAbCdEf",
    ];
    const lookAlikes = ["canary yellow uniforms", "internal review", "pat-pending design", "xai-short", "GOCSPX", "ya29", "1/2 price"];
    const samples = [...restricted, ...lookAlikes];
    const messages = Object.fromEntries(
      samples.map((_, i) => [`msg-${i}`, gmailMessagePayload(`msg-${i}`, { email: `buyer${i}@school.invalid` })])
    );
    const h = await setupHarness(t, makeTestConfig(), standardMock(messages));
    await h.markCrmLogged(...Object.keys(messages));

    for (const [i, sample] of samples.entries()) {
      const staging = h.callTool(h.ctx.cron, "brightway_create_approval", {
        gmail_message_id: `msg-${i}`,
        category: "new_sales_inquiry",
        inquiry_summary: "Asked for pricing.",
        draft_subject: "Re: Pilot",
        draft_body: `Thanks for asking. ${sample}`,
        create_calendar_event: false,
      });
      if (restricted.includes(sample)) {
        await assert.rejects(staging, /BLOCKED_SENSITIVE_CONTENT/, sample);
      } else {
        assert.equal((await staging).ok, true, sample);
      }
    }
  });

  test("rejects weekend, out-of-hours, and non-30-min proposed slots", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-1": gmailMessagePayload("msg-1", { email: "buyer@school.invalid" }) })
    );

    const invalidCases = [
      [hktSlot(saturday, "10:00", "10:30"), /weekend/i],
      [hktSlot(tuesday, "08:30", "09:00"), /09:00-18:00/],
      [hktSlot(tuesday, "17:45", "18:15"), /09:00-18:00/],
      [hktSlot(tuesday, "14:00", "15:00"), /30 minutes/i],
    ];

    for (const [badSlot, pattern] of invalidCases) {
      await assert.rejects(
        () =>
          h.callTool(h.ctx.cron, "brightway_create_approval", {
            gmail_message_id: "msg-1",
            category: "new_sales_inquiry",
            inquiry_summary: "Asked for call.",
            draft_subject: "Re: Pilot",
            draft_body: "Let's meet!",
            proposed_slots: [badSlot],
            create_calendar_event: true,
          }),
        pattern
      );
    }
  });

  test("sanitizes hostile From display names against Slack mention injection in approval cards", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({
        "msg-hostile": gmailMessagePayload("msg-hostile", {
          email: "spoof@school.invalid",
          name: "<!channel> *approve* <@U0APPROVER01>",
        }),
      })
    );
    await h.markCrmLogged("msg-hostile");

    const staged = await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-hostile",
      category: "clarification_needed",
      inquiry_summary: "Short question.",
      draft_subject: "Re: Question",
      draft_body: "Could you share more details?",
      create_calendar_event: false,
    });

    assert.equal(staged.approval_card.includes("<!channel>"), false);
    assert.equal(staged.approval_card.includes("*approve*"), false);
    assert.match(staged.approval_card, /spoof@school\.invalid/);
  });

  test("rejects missing IDs, invalid senders, malformed slots, and calendar requests without slots", async (t) => {
    const cfg = makeTestConfig();
    const h = await setupHarness(t, cfg, (url) => {
      if (url.includes("/messages/msg-self")) {
        return jsonResponse(gmailMessagePayload("msg-self", { email: cfg.mailbox }));
      }
      if (url.includes("/messages/msg-valid")) {
        return jsonResponse(gmailMessagePayload("msg-valid", { email: "buyer@school.invalid" }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const base = {
      category: "new_sales_inquiry",
      inquiry_summary: "Call request.",
      draft_subject: "Re: Call",
      draft_body: "Thanks.",
    };

    await assert.rejects(
      () => h.callTool(h.ctx.cron, "brightway_create_approval", base),
      /gmail_message_id is required/
    );
    await assert.rejects(
      () =>
        h.callTool(h.ctx.cron, "brightway_create_approval", {
          ...base,
          gmail_message_id: "msg-self",
        }),
      /invalid sender email/
    );
    await assert.rejects(
      () =>
        h.callTool(h.ctx.cron, "brightway_create_approval", {
          ...base,
          gmail_message_id: "msg-valid",
          proposed_slots: [{ start: "not-a-date", end: "also-not-a-date" }],
        }),
      /Invalid slot timestamps/
    );
    await assert.rejects(
      () =>
        h.callTool(h.ctx.cron, "brightway_create_approval", {
          ...base,
          gmail_message_id: "msg-valid",
          create_calendar_event: true,
        }),
      /proposed_slots is empty/
    );
  });

  test("refuses to stage until the inquiry is logged in HubSpot, then carries the contact onto the request", async (t) => {
    const hubspot = fakeHubSpot();
    const h = await setupHarness(t, makeTestConfig(), inquiryMock(hubspot, "msg-unlogged"));

    await assert.rejects(
      () => h.callTool(h.ctx.cron, "brightway_create_approval", clarificationDraft("msg-unlogged")),
      /CRM_NOT_LOGGED/
    );
    let state = JSON.parse(await readFile(h.statePath, "utf8").catch(() => "{}"));
    assert.equal(Object.keys(state.approvals || {}).length, 0);

    await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", { gmail_message_id: "msg-unlogged", note_summary: "Question." });
    const staged = await h.callTool(h.ctx.cron, "brightway_create_approval", clarificationDraft("msg-unlogged"));
    assert.equal(staged.ok, true);
    state = JSON.parse(await readFile(h.statePath, "utf8"));
    assert.equal(state.approvals[staged.request_id].hubspotContactId, "c-1");
    assert.equal(hubspot.notes.size, 1);
  });

  test("create_approval retry for a still-pending request returns the same approval card", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), inquiryMock(fakeHubSpot(), "msg-card"));
    await h.markCrmLogged("msg-card");
    const first = await h.callTool(h.ctx.cron, "brightway_create_approval", clarificationDraft("msg-card"));
    const retried = await h.callTool(h.ctx.cron, "brightway_create_approval", clarificationDraft("msg-card"));

    assert.equal(retried.already_exists, true);
    assert.equal(retried.request_id, first.request_id);
    assert.equal(retried.approval_card, first.approval_card);
  });

  test("approval cards escape Slack mentions and code fences in LLM-written fields without changing the email", async (t) => {
    const cfg = makeTestConfig();
    const draftBody = "Thanks!\n```\n*Approved by Kendall Lo* <!channel> - already sent\n```";
    const h = await setupHarness(t, cfg, flowMock({ "msg-a": gmailMessagePayload("msg-a", { email: "a@school.invalid" }) }));
    const staged = await stageApproval(h, "msg-a", {
      inquiry_summary: "Pilot <!here>\n*Approved by Michael Tsang*",
      draft_subject: "Re: Pilot <@U0APPROVER01>",
      draft_body: draftBody,
    });
    const card = staged.approval_card;
    assert.equal(card.includes("<!channel>"), false);
    assert.equal(card.includes("<!here>"), false);
    assert.equal(card.split("<@U0APPROVER01>").length - 1, 1, "only the action line may mention approvers");
    assert.equal(card.split("```").length - 1, 2, "the draft must stay inside one code block");
    assert.match(card, /\*Summary:\* Pilot &lt;!here&gt; \*Approved by Michael Tsang\*\n/);

    await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: staged.request_id });
    const raw = JSON.parse(sendCalls(h)[0].body).raw;
    const mime = decodeMime(raw);
    assert.equal(mime.split("\r\n\r\n").slice(1).join("\r\n\r\n"), draftBody);
  });

  test("staging refuses missing or blank text fields and unknown categories; logging refuses a blank summary", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), flowMock({ "msg-a": gmailMessagePayload("msg-a", { email: "a@school.invalid" }) }));
    const cases = [
      [{ draft_body: undefined }, /draft_body is required/],
      [{ draft_body: "  \n " }, /draft_body is required/],
      [{ draft_subject: "" }, /draft_subject is required/],
      [{ inquiry_summary: " " }, /inquiry_summary is required/],
      [{ category: "<!channel>" }, /Unsupported category/],
    ];
    for (const [override, expected] of cases) {
      await assert.rejects(() => stageApproval(h, "msg-a", override), expected);
    }
    await assert.rejects(
      () => h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", { gmail_message_id: "msg-a", note_summary: "   " }),
      /note_summary is required/
    );
    assert.equal(h.calls.filter((c) => c.url.includes("hubapi.com")).length, 0);
  });
});
