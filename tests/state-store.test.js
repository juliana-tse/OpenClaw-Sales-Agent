import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, readdir, stat, chmod } from "node:fs/promises";
import { jsonResponse, makeTestConfig, gmailMessagePayload, setupHarness, standardMock } from "./helpers/harness.js";

describe("local state store", { concurrency: false }, () => {
  test("serializes parallel state mutations atomically without corrupting JSON or losing updates", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({
        "msg-p1": gmailMessagePayload("msg-p1", { email: "p1@school.invalid", name: "P1" }),
        "msg-p2": gmailMessagePayload("msg-p2", { email: "p2@school.invalid", name: "P2" }),
        "msg-p3": gmailMessagePayload("msg-p3", { email: "p3@school.invalid", name: "P3" }),
      })
    );

    const ignoreIds = ["spam-1", "spam-2", "spam-3", "phish-1", "phish-2", "phish-3"];
    await Promise.all(
      ignoreIds.map((id) =>
        h.callTool(h.ctx.cron, "brightway_approval_manage", {
          action: "mark_ignored",
          gmail_message_id: id,
          reason: id.startsWith("spam") ? "spam" : "phishing",
        })
      )
    );

    await h.markCrmLogged("msg-p1", "msg-p2", "msg-p3");
    const staged = await Promise.all(
      ["msg-p1", "msg-p2", "msg-p3"].map((id) =>
        h.callTool(h.ctx.cron, "brightway_create_approval", {
          gmail_message_id: id,
          category: "clarification_needed",
          inquiry_summary: `Parallel ${id}`,
          draft_subject: `Re: ${id}`,
          draft_body: "Could you share more details?",
          create_calendar_event: false,
        })
      )
    );

    const persisted = JSON.parse(await readFile(h.statePath, "utf8"));
    for (const id of ignoreIds) {
      assert.equal(persisted.processedMessages[id]?.status, "ignored");
    }
    const reqIds = staged.map((r) => r.request_id).sort();
    assert.deepEqual(reqIds, ["REQ-001", "REQ-002", "REQ-003"]);
    assert.equal(Object.keys(persisted.approvals).length, 3);
  });

  test("fails closed on corrupt state and preserves the corrupt file for recovery", async (t) => {
    const h = await setupHarness(t, makeTestConfig());
    const corrupt = "{not valid json";
    await writeFile(h.statePath, corrupt);

    await assert.rejects(
      () =>
        h.callTool(h.ctx.cron, "brightway_approval_manage", {
          action: "mark_ignored",
          gmail_message_id: "msg-corrupt",
        }),
      /JSON/
    );
    assert.equal(await readFile(h.statePath, "utf8"), corrupt);
    assert.equal(h.calls.length, 0);
  });

  test("keeps state mode 0600, leaves no temp files, and caps the audit log at 200", async (t) => {
    const h = await setupHarness(t, makeTestConfig());
    await Promise.all(
      Array.from({ length: 220 }, (_, i) =>
        h.callTool(h.ctx.cron, "brightway_approval_manage", {
          action: "mark_ignored",
          gmail_message_id: `bulk-${i}`,
          reason: "stress",
        })
      )
    );

    const persisted = JSON.parse(await readFile(h.statePath, "utf8"));
    assert.equal(persisted.auditLog.length, 200);
    assert.equal((await stat(h.statePath)).mode & 0o777, 0o600);
    assert.deepEqual(
      (await readdir(h.dir)).filter((name) => name.includes(".tmp.")),
      []
    );
    assert.equal(Object.keys(persisted.processedMessages).length, 220);
  });

  test("leaves state and token files untouched and removes temp files when an atomic write fails", async (t) => {
    let refreshes = 0;
    const h = await setupHarness(t, makeTestConfig(), (url) => {
      if (url === "https://oauth2.googleapis.com/token") {
        refreshes += 1;
        return jsonResponse({ access_token: "new-token", expires_in: 3600 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await h.callTool(h.ctx.cron, "brightway_approval_manage", {
      action: "mark_ignored",
      gmail_message_id: "before-lock",
    });
    const stateBefore = await readFile(h.statePath, "utf8");
    const tokenBefore = JSON.stringify({ access_token: "old", refresh_token: "r", expiry_date: Date.now() - 1 });
    await writeFile(h.tokenPath, tokenBefore);

    await chmod(h.dir, 0o500);
    try {
      await assert.rejects(
        () =>
          h.callTool(h.ctx.cron, "brightway_approval_manage", {
            action: "mark_ignored",
            gmail_message_id: "during-lock",
          }),
        { code: "EACCES" }
      );
      await assert.rejects(() => h.callTool(h.ctx.cron, "brightway_inbox_scan", {}), { code: "EACCES" });
    } finally {
      await chmod(h.dir, 0o700);
    }

    assert.equal(refreshes, 1);
    assert.equal(await readFile(h.statePath, "utf8"), stateBefore);
    assert.equal(await readFile(h.tokenPath, "utf8"), tokenBefore);
    assert.deepEqual((await readdir(h.dir)).filter((name) => name.includes(".tmp.")), []);
  });
});
