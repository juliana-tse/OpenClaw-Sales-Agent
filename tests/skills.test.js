import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, readdir, stat, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SCOPES } from "../skills/google-mail-calendar/scripts/google.js";

const execFileAsync = promisify(execFile);
const GOOGLE_SCRIPT = resolve("skills/google-mail-calendar/scripts/google.js");
const HUBSPOT_SCRIPT = resolve("skills/hubspot-crm/scripts/hubspot.js");

function isolatedEnv(extra = {}) {
  return {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: "/nonexistent-test-home",
    ...extra,
  };
}

const FETCH_MOCK_PRELOAD = `
import { appendFileSync, readFileSync } from "node:fs";
const routes = JSON.parse(readFileSync(process.env.MOCK_FETCH_ROUTES, "utf8"));
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = init.method || "GET";
  const headers = Object.fromEntries(new Headers(init.headers || {}).entries());
  appendFileSync(
    process.env.MOCK_FETCH_LOG,
    JSON.stringify({ url: u, method, headers, body: init.body == null ? null : String(init.body) }) + "\\n"
  );
  const route = routes.find((r) => u.includes(r.match) && (!r.method || r.method === method));
  if (!route) throw new Error("UNEXPECTED_NETWORK: " + method + " " + u);
  if (route.throws) throw new Error(route.throws);
  const isJson = route.json !== undefined;
  return new Response(isJson ? JSON.stringify(route.json) : route.text ?? "", {
    status: route.status || 200,
    statusText: route.statusText || "",
    headers: { "content-type": isJson ? "application/json" : "text/plain" },
  });
};
`;

// Runs a helper script as a real CLI process with fetch replaced by canned routes.
// Unmatched requests throw, so a test fails loudly instead of reaching the network.
async function runCli(t, script, args, { routes = [], env = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "skill-cli-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const preload = join(dir, "fetch-mock.mjs");
  const routesPath = join(dir, "routes.json");
  const logPath = join(dir, "calls.jsonl");
  await writeFile(preload, FETCH_MOCK_PRELOAD);
  await writeFile(routesPath, JSON.stringify(routes));
  await writeFile(logPath, "");

  let code = 0;
  let stdout;
  let stderr;
  try {
    ({ stdout, stderr } = await execFileAsync(process.execPath, ["--import", preload, script, ...args], {
      env: isolatedEnv({
        MOCK_FETCH_ROUTES: routesPath,
        MOCK_FETCH_LOG: logPath,
        ...env,
      }),
    }));
  } catch (err) {
    ({ code, stdout, stderr } = err);
  }
  const calls = (await readFile(logPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { code, stdout, stderr, calls };
}

async function googleFiles(t, token, creds) {
  const dir = await mkdtemp(join(tmpdir(), "google-files-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credsPath = join(dir, "creds.json");
  const tokenPath = join(dir, "token.json");
  await writeFile(
    credsPath,
    JSON.stringify(
      creds || {
        installed: { client_id: "cid", client_secret: "csecret", redirect_uris: ["http://localhost"] },
      }
    )
  );
  if (token) await writeFile(tokenPath, JSON.stringify(token));
  return {
    tokenPath,
    env: {
      GOOGLE_OAUTH_CREDENTIALS: credsPath,
      GOOGLE_OAUTH_TOKEN: tokenPath,
      BRIGHTWAY_MAILBOX: "sales-bot@brightway-test.invalid",
    },
  };
}

const VALID_TOKEN = () => ({
  access_token: "cached-token",
  refresh_token: "refresh-value",
  scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.events",
  expiry_date: Date.parse("2100-01-01T00:00:00Z"),
});

describe("google-mail-calendar skill", () => {
  test("requests least-privilege OAuth scopes only (no Drive/Docs/Sheets/Slides/gmail.modify)", () => {
    assert.deepEqual(SCOPES, [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send",
      "https://www.googleapis.com/auth/calendar.events",
    ]);
    const joined = SCOPES.join(" ");
    for (const forbidden of ["drive", "docs", "sheets", "slides", "gmail.modify", "mail.google.com"]) {
      assert.equal(joined.includes(forbidden), false, `Forbidden scope substring found: ${forbidden}`);
    }
  });

  test("auth start generates scoped consent URL honoring injected mailbox with isolated env", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "google-skill-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const syntheticMailbox = "sales-bot@brightway-test.invalid";
    const credsPath = join(dir, "creds.json");
    await writeFile(
      credsPath,
      JSON.stringify({
        installed: {
          client_id: "fake-client-123",
          client_secret: "fake-secret-456",
          redirect_uris: ["http://localhost"],
        },
      })
    );

    const { stdout } = await execFileAsync(process.execPath, [GOOGLE_SCRIPT, "auth", "start"], {
      env: isolatedEnv({
        GOOGLE_OAUTH_CREDENTIALS: credsPath,
        GOOGLE_OAUTH_TOKEN: join(dir, "unused-token.json"),
        BRIGHTWAY_MAILBOX: syntheticMailbox,
      }),
    });

    const out = JSON.parse(stdout);
    const url = new URL(out.authUrl);
    assert.equal(url.origin, "https://accounts.google.com");
    assert.equal(url.searchParams.get("client_id"), "fake-client-123");
    assert.equal(url.searchParams.get("login_hint"), syntheticMailbox);
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("prompt"), "select_account consent");
    assert.equal(url.searchParams.get("scope"), SCOPES.join(" "));
  });

  test("prints usage without reading credentials or making network requests", async () => {
    const { stdout } = await execFileAsync(process.execPath, [GOOGLE_SCRIPT, "--help"], {
      env: isolatedEnv(),
    });
    assert.match(stdout, /google\.js auth start/);
    assert.match(stdout, /calendar list/);
  });

  test("rejects unknown commands and missing required flags before network access", async () => {
    const cases = [
      [["unknown", "command"], /Unknown command: unknown command/],
      [["calendar", "slots"], /Unknown command: calendar slots/],
      [["auth", "complete"], /--code is required/],
      [["gmail", "get"], /--id is required/],
    ];
    for (const [args, expected] of cases) {
      await assert.rejects(
        () => execFileAsync(process.execPath, [GOOGLE_SCRIPT, ...args], { env: isolatedEnv() }),
        (err) => {
          assert.equal(err.code, 1);
          assert.match(err.stderr, expected);
          return true;
        }
      );
    }
  });

  test("refreshes an expired token, persists it as mode 0600, and returns the new access token", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "google-refresh-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const credsPath = join(dir, "creds.json");
    const tokenPath = join(dir, "token.json");
    const preloadPath = join(dir, "mock-fetch.mjs");
    await writeFile(
      credsPath,
      JSON.stringify({
        installed: {
          client_id: "refresh-client",
          client_secret: "refresh-secret",
          redirect_uris: ["http://localhost"],
        },
      })
    );
    await writeFile(
      tokenPath,
      JSON.stringify({
        access_token: "expired",
        refresh_token: "refresh-value",
        expiry_date: Date.now() - 1,
      })
    );
    await writeFile(
      preloadPath,
      `globalThis.fetch = async (url, init) => {
        if (String(url) !== "https://oauth2.googleapis.com/token") throw new Error("UNEXPECTED_NETWORK: " + url);
        const body = new URLSearchParams(init.body);
        if (body.get("refresh_token") !== "refresh-value") throw new Error("wrong refresh token");
        return new Response(JSON.stringify({
          access_token: "fresh-token",
          expires_in: 3600,
          token_type: "Bearer"
        }), { status: 200, headers: { "content-type": "application/json" } });
      };`
    );
    const moduleUrl = pathToFileURL(GOOGLE_SCRIPT).href;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--import",
        preloadPath,
        "--input-type=module",
        "--eval",
        `const { getAccessToken } = await import(${JSON.stringify(moduleUrl)});
         const result = await getAccessToken();
         console.log(result.accessToken);`,
      ],
      {
        env: isolatedEnv({
          GOOGLE_OAUTH_CREDENTIALS: credsPath,
          GOOGLE_OAUTH_TOKEN: tokenPath,
        }),
      }
    );

    assert.equal(stdout.trim(), "fresh-token");
    assert.equal(JSON.parse(await readFile(tokenPath, "utf8")).access_token, "fresh-token");
    assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(dirname(tokenPath))).filter((f) => f.includes(".tmp.")), []);
  });

  test("auth start honors --hint, treats a trailing flag as boolean, and ignores stray positionals", async (t) => {
    const files = await googleFiles(t);
    const res = await runCli(t, GOOGLE_SCRIPT, ["auth", "start", "stray", "--hint", "other@school.invalid", "--verbose"], {
      env: files.env,
    });
    assert.equal(res.code, 0);
    const out = JSON.parse(res.stdout);
    assert.equal(new URL(out.authUrl).searchParams.get("login_hint"), "other@school.invalid");
    assert.equal(out.expectedAccount, "other@school.invalid");
    assert.deepEqual(res.calls, []);
  });

  test("rejects credentials without client_id, client_secret, and redirect_uris", async (t) => {
    const files = await googleFiles(t, null, { web: { client_id: "only-id" } });
    const res = await runCli(t, GOOGLE_SCRIPT, ["auth", "start"], { env: files.env });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Invalid Google OAuth credentials JSON/);
  });

  test("auth status reuses a valid cached token without refreshing", async (t) => {
    const files = await googleFiles(t, VALID_TOKEN());
    const res = await runCli(t, GOOGLE_SCRIPT, ["auth", "status"], {
      env: files.env,
      routes: [{ match: "/users/me/profile", json: { emailAddress: "sales-bot@brightway-test.invalid", messagesTotal: 7 } }],
    });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), {
      ok: true,
      emailAddress: "sales-bot@brightway-test.invalid",
      messagesTotal: 7,
      scopes: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/calendar.events",
      ],
    });
    assert.equal(res.calls.length, 1);
    assert.equal(res.calls[0].headers.authorization, "Bearer cached-token");
  });

  test("fails without a refresh token, and leaves the token file unchanged when refresh is rejected", async (t) => {
    const noRefresh = await googleFiles(t, { access_token: "old", expiry_date: Date.now() - 1 });
    const missing = await runCli(t, GOOGLE_SCRIPT, ["auth", "status"], { env: noRefresh.env });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /No refresh_token in Google OAuth token file/);
    assert.deepEqual(missing.calls, []);

    const expired = { access_token: "old", refresh_token: "r", expiry_date: Date.now() - 1 };
    const rejected = await googleFiles(t, expired);
    const res = await runCli(t, GOOGLE_SCRIPT, ["auth", "status"], {
      env: rejected.env,
      routes: [
        { match: "oauth2.googleapis.com/token", status: 400, json: { error: "invalid_grant", error_description: "Token revoked." } },
      ],
    });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Google token refresh failed \(400\): Token revoked\./);
    assert.deepEqual(JSON.parse(await readFile(rejected.tokenPath, "utf8")), expired);
  });

  test("reports Google API errors from JSON bodies and falls back to the HTTP status text for non-JSON bodies", async (t) => {
    const files = await googleFiles(t, VALID_TOKEN());
    const jsonErr = await runCli(t, GOOGLE_SCRIPT, ["auth", "status"], {
      env: files.env,
      routes: [{ match: "/users/me/profile", status: 403, json: { error: { message: "Insufficient scope" } } }],
    });
    assert.equal(jsonErr.code, 1);
    assert.match(jsonErr.stderr, /Google API 403: Insufficient scope/);

    const htmlErr = await runCli(t, GOOGLE_SCRIPT, ["auth", "status"], {
      env: files.env,
      routes: [{ match: "/users/me/profile", status: 502, statusText: "Bad Gateway", text: "<html>upstream</html>" }],
    });
    assert.equal(htmlErr.code, 1);
    assert.match(htmlErr.stderr, /Google API 502: Bad Gateway/);
  });

  test("auth complete rejects a redirect URL without a code and a failed code exchange", async (t) => {
    const files = await googleFiles(t);
    const noCode = await runCli(t, GOOGLE_SCRIPT, ["auth", "complete", "--code", "http://localhost/?state=abc"], {
      env: files.env,
    });
    assert.equal(noCode.code, 1);
    assert.match(noCode.stderr, /does not contain a code= parameter/);
    assert.deepEqual(noCode.calls, []);

    const failed = await runCli(t, GOOGLE_SCRIPT, ["auth", "complete", "--code", "raw-code"], {
      env: files.env,
      routes: [{ match: "oauth2.googleapis.com/token", status: 400, json: { error: "invalid_grant" } }],
    });
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /OAuth code exchange failed \(400\): invalid_grant/);
    await assert.rejects(() => access(files.tokenPath));
  });

  test("auth complete revokes and refuses to save a grant with no refresh token, even if revoke fails", async (t) => {
    const files = await googleFiles(t);
    const res = await runCli(t, GOOGLE_SCRIPT, ["auth", "complete", "--code", "raw-code"], {
      env: files.env,
      routes: [
        { match: "oauth2.googleapis.com/token", json: { access_token: "short-lived" } },
        { match: "oauth2.googleapis.com/revoke", throws: "network down" },
      ],
    });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /No refresh_token returned/);
    const revoke = res.calls.find((c) => c.url.endsWith("/revoke"));
    assert.equal(new URLSearchParams(revoke.body).get("token"), "short-lived");
    await assert.rejects(() => access(files.tokenPath));
  });

  test("auth complete revokes the grant and saves nothing when the wrong mailbox signed in", async (t) => {
    const files = await googleFiles(t);
    const res = await runCli(t, GOOGLE_SCRIPT, ["auth", "complete", "--code", "raw-code"], {
      env: files.env,
      routes: [
        { match: "oauth2.googleapis.com/token", json: { access_token: "at", refresh_token: "rt" } },
        { match: "/users/me/profile", json: { emailAddress: "personal@gmail.invalid" } },
        { match: "oauth2.googleapis.com/revoke", json: {} },
      ],
    });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /WRONG ACCOUNT GUARD: Authenticated as "personal@gmail\.invalid"/);
    const revoke = res.calls.find((c) => c.url.endsWith("/revoke"));
    assert.equal(new URLSearchParams(revoke.body).get("token"), "rt");
    await assert.rejects(() => access(files.tokenPath));
  });

  test("auth complete exchanges the code from a redirect URL and saves a mode-0600 token for the expected mailbox", async (t) => {
    const files = await googleFiles(t);
    const res = await runCli(
      t,
      GOOGLE_SCRIPT,
      ["auth", "complete", "--code", "http://localhost/?code=the-code&scope=x", "--expect", "Sales-Bot@Brightway-Test.invalid"],
      {
        env: files.env,
        routes: [
          {
            match: "oauth2.googleapis.com/token",
            json: { access_token: "at", refresh_token: "rt", scope: "s1 s2", token_type: "Bearer", expires_in: 1200 },
          },
          { match: "/users/me/profile", json: { emailAddress: "sales-bot@brightway-test.invalid", messagesTotal: 3 } },
        ],
      }
    );
    assert.equal(res.code, 0, res.stderr);
    const exchange = new URLSearchParams(res.calls[0].body);
    assert.equal(exchange.get("code"), "the-code");
    assert.equal(exchange.get("redirect_uri"), "http://localhost");
    assert.equal(exchange.get("grant_type"), "authorization_code");
    assert.equal(res.calls[1].headers.authorization, "Bearer at");
    assert.deepEqual(JSON.parse(res.stdout).scopes, ["s1", "s2"]);
    const saved = JSON.parse(await readFile(files.tokenPath, "utf8"));
    assert.equal(saved.refresh_token, "rt");
    assert.equal((await stat(files.tokenPath)).mode & 0o777, 0o600);
  });

  test("gmail list forwards --max and --query, encodes message IDs, and fetches only the first page", async (t) => {
    const files = await googleFiles(t, VALID_TOKEN());
    const res = await runCli(t, GOOGLE_SCRIPT, ["gmail", "list", "--max", "2", "--query", "is:unread"], {
      env: files.env,
      routes: [
        { match: "/messages?", json: { messages: [{ id: "m1" }, { id: "m/2" }], nextPageToken: "page-2" } },
        {
          match: "/messages/m1?",
          json: {
            id: "m1",
            threadId: "t1",
            labelIds: ["INBOX"],
            snippet: "hello",
            payload: { headers: [{ name: "From", value: "a@school.invalid" }, { name: "SUBJECT", value: "Pilot" }] },
          },
        },
        { match: "/messages/m%2F2?", json: { id: "m/2", threadId: "t2" } },
      ],
    });
    assert.equal(res.code, 0, res.stderr);
    const listUrl = new URL(res.calls[0].url);
    assert.equal(listUrl.searchParams.get("maxResults"), "2");
    assert.equal(listUrl.searchParams.get("q"), "is:unread");
    assert.equal(res.calls.filter((c) => c.url.includes("/messages?")).length, 1);

    const out = JSON.parse(res.stdout);
    assert.equal(out.count, 2);
    assert.equal(out.nextPageToken, "page-2");
    assert.deepEqual(out.messages[0], {
      id: "m1",
      threadId: "t1",
      labelIds: ["INBOX"],
      date: null,
      from: "a@school.invalid",
      to: null,
      subject: "Pilot",
      snippet: "hello",
    });
    assert.deepEqual(out.messages[1].labelIds, []);

    const empty = await runCli(t, GOOGLE_SCRIPT, ["gmail", "list"], {
      env: files.env,
      routes: [{ match: "/messages?", json: {} }],
    });
    assert.deepEqual(JSON.parse(empty.stdout), { count: 0, nextPageToken: null, messages: [] });
    assert.equal(new URL(empty.calls[0].url).searchParams.get("maxResults"), "25");
  });

  test("gmail get maps headers and extracts plain-text bodies from every MIME shape", async (t) => {
    const files = await googleFiles(t, VALID_TOKEN());
    const b64 = (s) => Buffer.from(s).toString("base64url");
    const part = (mimeType, text) => ({ mimeType, body: { data: b64(text) } });
    const cases = [
      ["plain", part("text/plain", "plain body"), "plain body"],
      ["alternative", { mimeType: "multipart/alternative", parts: [part("text/html", "<b>x</b>"), part("text/plain", "alt plain")] }, "alt plain"],
      [
        "nested",
        {
          mimeType: "multipart/mixed",
          parts: [
            { mimeType: "application/pdf", body: {} },
            { mimeType: "multipart/alternative", parts: [part("text/plain", "deep plain")] },
          ],
        },
        "deep plain",
      ],
      ["html-only", part("text/html", "<p>Hello <i>there</i></p>"), "Hello there"],
      ["attachment-only", { mimeType: "multipart/mixed", parts: [{ mimeType: "application/pdf", body: {} }] }, ""],
      ["no-payload", undefined, ""],
    ];
    for (const [name, payload, expected] of cases) {
      const res = await runCli(t, GOOGLE_SCRIPT, ["gmail", "get", "--id", "id/1"], {
        env: files.env,
        routes: [
          {
            match: "/messages/id%2F1?format=full",
            json: {
              id: "id/1",
              threadId: "t",
              internalDate: "1700000000000",
              payload: payload && {
                ...payload,
                headers: [
                  { name: "From", value: "a@school.invalid" },
                  { name: "Cc", value: "c@school.invalid" },
                  { name: "Reply-To", value: "r@school.invalid" },
                  { name: "Message-ID", value: "<abc@school.invalid>" },
                ],
              },
            },
          },
        ],
      });
      assert.equal(res.code, 0, `${name}: ${res.stderr}`);
      const out = JSON.parse(res.stdout);
      assert.equal(out.untrusted_body, expected, name);
      if (payload) {
        assert.equal(out.headers.cc, "c@school.invalid");
        assert.equal(out.headers.replyTo, "r@school.invalid");
        assert.equal(out.headers.messageId, "<abc@school.invalid>");
        assert.equal(out.headers.subject, null);
      }
    }
  });

  test("calendar list honors --from/--to and flags which events block time", async (t) => {
    const files = await googleFiles(t, VALID_TOKEN());
    const res = await runCli(
      t,
      GOOGLE_SCRIPT,
      ["calendar", "list", "--from", "2026-12-07T00:00:00Z", "--to", "2026-12-08T00:00:00Z"],
      {
        env: files.env,
        routes: [
          {
            match: "/calendars/primary/events?",
            json: {
              items: [
                { id: "busy", status: "confirmed", summary: "Demo", start: { dateTime: "2026-12-07T10:00:00+08:00" }, end: { dateTime: "2026-12-07T11:00:00+08:00" } },
                { id: "cancelled", status: "cancelled", start: { dateTime: "x" }, end: { dateTime: "y" } },
                { id: "free", status: "confirmed", transparency: "transparent", start: { date: "2026-12-07" }, end: { date: "2026-12-08" } },
                { id: "wfh", status: "confirmed", eventType: "workingLocation", start: { date: "2026-12-07" }, end: { date: "2026-12-08" } },
              ],
            },
          },
        ],
      }
    );
    assert.equal(res.code, 0, res.stderr);
    const url = new URL(res.calls[0].url);
    assert.equal(url.searchParams.get("timeMin"), "2026-12-07T00:00:00Z");
    assert.equal(url.searchParams.get("timeMax"), "2026-12-08T00:00:00Z");
    assert.equal(url.searchParams.get("timeZone"), "Asia/Hong_Kong");
    const out = JSON.parse(res.stdout);
    assert.deepEqual(
      out.events.map((e) => [e.id, e.blocksTime]),
      [["busy", true], ["cancelled", false], ["free", false], ["wfh", false]]
    );
    assert.deepEqual(out.events[1], {
      id: "cancelled",
      status: "cancelled",
      eventType: "default",
      transparency: "opaque",
      blocksTime: false,
      summary: "(no title)",
      start: "x",
      end: "y",
    });
    assert.equal(out.events[2].start, "2026-12-07");
  });
});

describe("hubspot-crm skill", () => {
  test("prints CLI usage cleanly on --help", async () => {
    const { stdout } = await execFileAsync(process.execPath, [HUBSPOT_SCRIPT, "--help"], {
      env: isolatedEnv(),
    });
    assert.match(stdout, /hubspot\.js contacts\|companies\|deals/);
  });

  test("fails fast with exit code 1 when HUBSPOT_ACCESS_TOKEN is missing", async () => {
    await assert.rejects(
      () => execFileAsync(process.execPath, [HUBSPOT_SCRIPT, "contacts", "list"], { env: isolatedEnv() }),
      (err) => {
        assert.equal(err.code, 1);
        assert.match(err.stderr, /HUBSPOT_ACCESS_TOKEN is not set/);
        return true;
      }
    );
  });

  test("rejects unknown resources, unknown actions, and missing required flags", async () => {
    const env = isolatedEnv({ HUBSPOT_ACCESS_TOKEN: "synthetic-test-token" });
    const cases = [
      [["tickets", "list"], /Unknown resource: tickets/],
      [["contacts", "remove"], /Unknown action: remove/],
      [["contacts", "search"], /--query is required/],
      [["contacts", "get"], /--id is required/],
    ];
    for (const [args, expected] of cases) {
      await assert.rejects(
        () => execFileAsync(process.execPath, [HUBSPOT_SCRIPT, ...args], { env }),
        (err) => {
          assert.equal(err.code, 1);
          assert.match(err.stderr, expected);
          return true;
        }
      );
    }
  });

  const hubspotEnv = { HUBSPOT_ACCESS_TOKEN: "synthetic-test-token" };

  test("list sends the bearer token, custom limit and properties, and fetches only one page", async (t) => {
    const page = { results: [{ id: "c1" }], paging: { next: { after: "c2" } } };
    const res = await runCli(t, HUBSPOT_SCRIPT, ["contacts", "list", "--limit", "3", "--properties", "email,firstname"], {
      env: hubspotEnv,
      routes: [{ match: "/crm/v3/objects/contacts?", method: "GET", json: page }],
    });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), page);
    assert.equal(res.calls.length, 1);
    assert.equal(res.calls[0].headers.authorization, "Bearer synthetic-test-token");
    const url = new URL(res.calls[0].url);
    assert.equal(url.searchParams.get("limit"), "3");
    assert.equal(url.searchParams.get("properties"), "email,firstname");
  });

  test("search accepts the --q alias and sends default properties as an array", async (t) => {
    const res = await runCli(t, HUBSPOT_SCRIPT, ["companies", "search", "--q", "Academy", "--limit", "2"], {
      env: hubspotEnv,
      routes: [{ match: "/crm/v3/objects/companies/search", method: "POST", json: { total: 0, results: [] } }],
    });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.calls[0].body), {
      query: "Academy",
      limit: 2,
      properties: ["name", "domain", "industry"],
    });
  });

  test("get URL-encodes the ID and uses the default deal properties", async (t) => {
    const res = await runCli(t, HUBSPOT_SCRIPT, ["deals", "get", "--id", "d/1"], {
      env: hubspotEnv,
      routes: [{ match: "/crm/v3/objects/deals/d%2F1?", json: { id: "d/1" } }],
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(new URL(res.calls[0].url).searchParams.get("properties"), "dealname,amount,dealstage,closedate");
  });

  test("reports HubSpot errors from JSON, plain-text, and empty bodies", async (t) => {
    const cases = [
      [{ status: 429, json: { message: "You have reached your rate limit." } }, /HubSpot 429: You have reached your rate limit\./],
      [{ status: 502, text: "upstream down" }, /HubSpot 502: upstream down/],
      [{ status: 404, statusText: "Not Found" }, /HubSpot 404: Not Found/],
    ];
    for (const [route, expected] of cases) {
      const res = await runCli(t, HUBSPOT_SCRIPT, ["contacts", "list"], {
        env: hubspotEnv,
        routes: [{ match: "/crm/v3/objects/contacts?", ...route }],
      });
      assert.equal(res.code, 1);
      assert.match(res.stderr, expected);
    }
  });
});
