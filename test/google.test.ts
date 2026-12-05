// Gmail and Google Calendar through the built-in Google server, against a
// fake Google: "needs setup" until the OAuth client is in place, sign-in
// stubs and the connect page, one Google sign-in for both upstreams,
// tokens handed to the stdio server per call, refresh, a revoked refresh
// token, the shipped policy's "ask Sam first" rules, and a refresh racing a
// Disconnect, a new sign-in or a reconnect.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { CALENDAR_SCOPES, FAKE_CLIENT, FAKE_EMAIL, GMAIL_OPTIONAL_SCOPES, GMAIL_SCOPES, type FakeGoogle, startFakeGoogle } from "./fixtures/fakeGoogle.ts";
import {
  type Gateway,
  adminHeaders,
  csrfFrom,
  legacyClient,
  modernClient,
  postForm,
  startGateway,
  stdioUpstream,
  textOf,
} from "./helpers.ts";

const policy = JSON.parse(readFileSync(new URL("../config/policy.example.json", import.meta.url), "utf8")) as unknown;

type Status = { id: string; title: string; state: string; message: string; connectUrl: string; tools: number };

describe("Gmail and Google Calendar", () => {
  let gateway: Gateway;
  let google: FakeGoogle;

  before(async () => {
    google = await startFakeGoogle();
    gateway = await startGateway({
      upstreams: [
        stdioUpstream(),
        { id: "gmail", title: "Gmail (personal)", prefix: "gmail", type: "google", service: "gmail", account: "google" },
        { id: "gcal", title: "Google Calendar (personal)", prefix: "gcal", type: "google", service: "calendar", account: "google" },
      ],
      policy,
      server: { googleEndpoints: google.endpoints, googleApiBase: google.url },
    });
  });

  after(async () => {
    await gateway?.close();
    await google?.close();
  });

  const health = async () =>
    ((await (await fetch(`${gateway.url}/health`)).json()) as { upstreams: Record<string, Status> }).upstreams;
  const tokenFile = () => join(gateway.layout.oauthDir, "google.json");
  const clientFile = () => join(gateway.layout.clientsDir, "google.json");
  const state = (id: string) => gateway.manager.get(id)!.state;

  /** Connect from the deep-link page, through the fake consent screen and back. */
  async function signIn(id = "gmail"): Promise<URL> {
    const csrf = await csrfFrom(`${gateway.url}/admin/connect/${id}`);
    const start = await postForm(`${gateway.url}/admin/upstreams/${id}/connect`, { csrf });
    assert.equal(start.status, 303);
    const authorize = new URL(start.headers.get("location")!);
    const consent = await fetch(authorize, { redirect: "manual" });
    assert.equal(consent.status, 302);
    const done = await fetch(consent.headers.get("location")!, { headers: adminHeaders(), redirect: "manual" });
    assert.equal(done.status, 303);
    assert.equal(done.headers.get("location"), `/admin?connected=${id}`);
    await gateway.manager.get("gmail")!.connect();
    await gateway.manager.get("gcal")!.connect();
    return authorize;
  }

  it("needs setting up until the OAuth client is in place, and starts no server", async () => {
    assert.equal(state("gmail"), "needs_setup");
    assert.equal(state("gcal"), "needs_setup");
    const statuses = await health();
    assert.deepEqual(statuses.gmail, {
      id: "gmail",
      title: "Gmail (personal)",
      state: "needs_setup",
      message: "Needs a Google OAuth client in secrets/clients/google.json.",
      connectUrl: `${gateway.url}/admin/connect/gmail`,
      tools: 0,
    });
    assert.equal(statuses.fake!.state, "connected");
    assert.ok(!gateway.logs.some((line) => line.includes("built-in Google server")));
  });

  it("lists one sign_in stub per signed-out service, in each agent's naming style", async () => {
    const codex = await legacyClient(gateway, "codex");
    const { tools } = await codex.listTools();
    const google = tools.filter((tool) => /^(gmail|gcal)__/.test(tool.name));
    assert.deepEqual(google.map((tool) => tool.name), ["gmail__sign_in", "gcal__sign_in"]);
    assert.match(google[0]!.description!, new RegExp(`Gmail \\(personal\\) isn't set up yet.*${gateway.url}/admin/connect/gmail`));
    const called = await codex.callTool({ name: "gmail__sign_in", arguments: {} });
    assert.equal(called.isError, undefined);
    assert.match(textOf(called), /Ask Sam to open .*\/admin\/connect\/gmail/);
    await codex.close();

    const grok = await modernClient(gateway, "grok");
    const grokTools = (await grok.listTools()).tools.map((tool) => tool.name);
    assert.ok(grokTools.includes("gmail_sign_in") && grokTools.includes("gcal_sign_in"));
    assert.ok(!grokTools.some((name) => name.includes("__")));
    assert.match(textOf(await grok.callTool({ name: "gcal_sign_in", arguments: {} })), /admin\/connect\/gcal/);
    await grok.close();
  });

  it("serves a connect page per service, for Sam's login only", async () => {
    assert.equal((await fetch(`${gateway.url}/admin/connect/gmail`)).status, 403);
    assert.equal(
      (await fetch(`${gateway.url}/admin/connect/gmail`, { headers: { "Tailscale-User-Login": "someone@else.com" } })).status,
      403,
    );
    assert.equal((await fetch(`${gateway.url}/admin/connect/nope`, { headers: adminHeaders() })).status, 404);
    const page = await fetch(`${gateway.url}/admin/connect/gmail`, { headers: adminHeaders() });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /form-action 'self' https:/);
    const html = await page.text();
    assert.match(html, /<h1>Gmail \(personal\)<\/h1>/);
    assert.match(html, /Needs setting up/);
    assert.match(html, /secrets\/clients\/google\.json/);
    assert.match(html, /action="\/admin\/upstreams\/gmail\/connect">\s*<input type="hidden" name="csrf"/);
    assert.ok(!html.includes("—"), "no em dashes");
    // A page for a service without a sign-in still works.
    const fake = await (await fetch(`${gateway.url}/admin/connect/fake`, { headers: adminHeaders() })).text();
    assert.match(fake, /Connected/);
    assert.ok(!fake.includes("/connect\">"));
  });

  it("says what's missing when Connect is pressed without a client", async () => {
    const csrf = await csrfFrom(`${gateway.url}/admin/connect/gmail`);
    const response = await postForm(`${gateway.url}/admin/upstreams/gmail/connect`, { csrf });
    assert.equal(response.status, 303);
    const page = await (await fetch(new URL(response.headers.get("location")!, gateway.url), { headers: adminHeaders() })).text();
    assert.match(page, /Needs a Google OAuth client in secrets\/clients\/google\.json/);
  });

  it("signs in once for both services, with offline access and PKCE", async () => {
    mkdirSync(gateway.layout.clientsDir, { recursive: true, mode: 0o700 });
    // The file Google's console downloads.
    writeFileSync(clientFile(), JSON.stringify({ web: { ...FAKE_CLIENT, redirect_uris: [] } }), { mode: 0o600 });
    await gateway.manager.get("gmail")!.connect();
    assert.equal(state("gmail"), "needs_sign_in");
    assert.equal((await health()).gmail!.state, "signed_out");

    const authorize = await signIn("gmail");
    const params = authorize.searchParams;
    assert.equal(`${authorize.origin}${authorize.pathname}`, google.endpoints.authorize);
    assert.equal(params.get("access_type"), "offline");
    assert.equal(params.get("prompt"), "consent");
    assert.equal(params.get("redirect_uri"), `${gateway.url}/oauth/callback`);
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.ok((params.get("state") ?? "").length >= 32);
    assert.deepEqual(new Set(params.get("scope")!.split(" ")), new Set(["openid", "email", ...GMAIL_SCOPES, ...GMAIL_OPTIONAL_SCOPES, ...CALENDAR_SCOPES]));
    assert.equal(google.stats.codeExchanges, 1);

    assert.equal(state("gmail"), "ready");
    assert.equal(state("gcal"), "ready");
    assert.equal(statSync(tokenFile()).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(tokenFile(), "utf8"));
    assert.ok(stored.refreshToken && stored.accessToken);
    assert.equal(stored.email, FAKE_EMAIL);
    assert.equal(stored.codeVerifier, undefined);
    assert.ok(!readFileSync(tokenFile(), "utf8").includes(FAKE_CLIENT.client_secret));

    const statuses = await health();
    assert.equal(statuses.gmail!.state, "connected");
    assert.equal(statuses.gmail!.tools, 11);
    assert.equal(statuses.gcal!.tools, 5);
    // /health is open on the tailnet: no email, no tokens.
    const raw = await (await fetch(`${gateway.url}/health`)).text();
    assert.ok(!raw.includes(FAKE_EMAIL) && !raw.includes(stored.accessToken));

    const page = await (await fetch(`${gateway.url}/admin/connect/gcal`, { headers: adminHeaders() })).text();
    assert.match(page, new RegExp(`Google account</dt><dd>${FAKE_EMAIL}`));
    assert.match(page, /Sign in again/);
  });

  it("lists the Gmail and Calendar tools instead of the stubs", async () => {
    const client = await legacyClient(gateway, "codex");
    const names = (await client.listTools()).tools.map((tool) => tool.name).filter((name) => /^(gmail|gcal)__/.test(name));
    assert.deepEqual(names, [
      "gmail__search_threads",
      "gmail__get_thread",
      "gmail__get_message",
      "gmail__wait_for_mail",
      "gmail__list_labels",
      "gmail__create_label",
      "gmail__update_label",
      "gmail__modify_thread_labels",
      "gmail__create_draft",
      "gmail__update_draft",
      "gmail__send_message",
      "gcal__list_calendars",
      "gcal__list_events",
      "gcal__get_event",
      "gcal__create_event",
      "gcal__update_event",
    ]);
    // A stale stub name says to list again.
    assert.match(textOf(await client.callTool({ name: "gmail__sign_in", arguments: {} })), /signed in now/);
    await client.close();
  });

  it("reads mail", async () => {
    const client = await legacyClient(gateway, "codex");
    const search = JSON.parse(textOf(await client.callTool({ name: "gmail__search_threads", arguments: { query: "from:ann" } })));
    assert.equal(search.threads[0].threadId, "t1");
    assert.equal(search.threads[0].subject, "Lunch");
    assert.equal(search.threads[0].unread, true);
    const thread = JSON.parse(textOf(await client.callTool({ name: "gmail__get_thread", arguments: { threadId: "t1" } })));
    assert.equal(thread.messages[0].body, "Lunch on Friday?\nAnn");
    assert.deepEqual(thread.messages[0].attachments, [{ filename: "menu.pdf", mimeType: "application/pdf", size: 1234 }]);
    assert.equal(thread.messages[1].body, "Sure & see you then");
    const labels = JSON.parse(textOf(await client.callTool({ name: "gmail__list_labels", arguments: {} })));
    assert.equal(labels.labels[1].name, "Receipts");
    const missing = await client.callTool({ name: "gmail__get_thread", arguments: { threadId: "nope" } });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /Google answered 404/);
    const bad = await client.callTool({ name: "gmail__search_threads", arguments: { maxResults: 500 } });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /maxResults must be a whole number from 1 to 25/);
    await client.close();
  });

  it("creates drafts straight away but holds a send for Sam", async () => {
    const client = await legacyClient(gateway, "codex");
    const draft = await client.callTool({
      name: "gmail__create_draft",
      arguments: { to: ["ann@example.com"], body: "See you then", replyToMessageId: "m1" },
    });
    assert.equal(draft.isError, undefined, textOf(draft));
    const raw = Buffer.from(google.drafts[0]!.raw, "base64url").toString("utf8");
    assert.match(raw, /^To: ann@example.com\r\nSubject: Re: Lunch\r\nIn-Reply-To: <m1@example.com>\r\nReferences: <m1@example.com>\r\n/);
    assert.equal(google.drafts[0]!.threadId, "t1");

    const send = await client.callTool({
      name: "gmail__send_message",
      arguments: { to: "ann@example.com", subject: "Hi", body: "Hello" },
    });
    assert.match(textOf(send), /Waiting for Sam to approve this/);
    assert.equal(google.sent.length, 0);
    const id = /id (ap_[A-Za-z0-9_-]+)/.exec(textOf(send))![1]!;
    gateway.approvals.decide(id, "approved");
    const result = await client.callTool({ name: "connectors__await_approval", arguments: { id } });
    assert.equal(JSON.parse(textOf(result)).sent, true);
    assert.equal(google.sent.length, 1);
    assert.match(Buffer.from(google.sent[0]!.raw, "base64url").toString("utf8"), /Subject: Hi/);
    await client.close();
  });

  it("drafts and sends HTML with an uploaded inline screenshot, and shows it on the approval page", async () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");
    const upload = (headers: Record<string, string>, body: Uint8Array = png, query = "?filename=portal.png") =>
      fetch(`${gateway.url}/uploads${query}`, { method: "POST", headers: { "content-type": "image/png", ...headers }, body });
    // Only with an agent's token, and only so big.
    assert.equal((await upload({})).status, 401);
    assert.equal((await upload({ authorization: "Bearer nope" })).status, 401);
    const auth = { authorization: `Bearer ${gateway.tokens.codex}` };
    assert.equal((await upload(auth, new Uint8Array(3 * 1024 * 1024 + 1))).status, 413);
    assert.equal((await upload(auth, png, "?filename=../x.png")).status, 400);
    const uploaded = (await (await upload(auth)).json()) as { uploadId: string; filename: string; size: number };
    assert.match(uploaded.uploadId, /^up_/);
    assert.equal(uploaded.filename, "portal.png");
    assert.equal(uploaded.size, png.length);

    const client = await legacyClient(gateway, "codex");
    const tools = (await client.listTools()).tools;
    // The description tells agents where to upload.
    assert.ok(JSON.stringify(tools.find((tool) => tool.name === "gmail__create_draft")!.inputSchema).includes(`${gateway.url}/uploads`));
    const email = {
      to: ["ann@example.com"],
      subject: "Portal",
      body: "The new portal, screenshot below.",
      htmlBody: '<p>The new portal:</p><img src="cid:portal" width="600">',
      attachments: [{ uploadId: uploaded.uploadId, inline: true, contentId: "portal" }],
    };
    const draft = await client.callTool({ name: "gmail__create_draft", arguments: email });
    assert.equal(draft.isError, undefined, textOf(draft));
    const raw = Buffer.from(google.drafts.at(-1)!.raw, "base64url").toString("utf8");
    assert.match(raw, /Content-Type: multipart\/related/);
    assert.match(raw, /Content-Type: image\/png; name="portal.png"\r\nContent-Disposition: inline; filename="portal.png"\r\nContent-ID: <portal>/);
    assert.ok(raw.includes(png.toString("base64")));

    // A broken cid: link fails here, not as a missing picture in Gmail.
    const typo = await client.callTool({ name: "gmail__create_draft", arguments: { ...email, htmlBody: '<img src="cid:portl">' } });
    assert.equal(typo.isError, true);
    assert.match(textOf(typo), /htmlBody has no <img src="cid:portal">/);

    // update_draft keeps the draft's thread, reply headers and subject.
    const updated = await client.callTool({
      name: "gmail__update_draft",
      arguments: { draftId: "d1", to: ["ann@example.com"], body: "Changed", htmlBody: "<b>Changed</b>" },
    });
    assert.equal(updated.isError, undefined, textOf(updated));
    const update = google.draftUpdates.at(-1)!;
    assert.equal(update.body.id, "d1");
    assert.equal(update.body.message.threadId, "t1");
    const updatedRaw = Buffer.from(update.body.message.raw, "base64url").toString("utf8");
    assert.match(updatedRaw, /Subject: Re: Lunch\r\nIn-Reply-To: <m1@example.com>\r\nReferences: <m1@example.com>\r\n/);
    assert.match(updatedRaw, /multipart\/alternative/);
    const missing = await client.callTool({ name: "gmail__update_draft", arguments: { draftId: "nope", to: ["a@b.c"], body: "x" } });
    assert.equal(missing.isError, true);

    // The send waits for Sam, whose page shows the picture that will go.
    const send = await client.callTool({ name: "gmail__send_message", arguments: email });
    assert.match(textOf(send), /Waiting for Sam/);
    const id = /id (ap_[A-Za-z0-9_-]+)/.exec(textOf(send))![1]!;
    const page = await fetch(`${gateway.url}/approvals/${id}`, { headers: adminHeaders() });
    assert.match(page.headers.get("content-security-policy")!, /img-src data:/);
    const pageHtml = await page.text();
    assert.ok(pageHtml.includes(`<img alt="portal.png" src="data:image/png;base64,${png.toString("base64")}">`));
    gateway.approvals.decide(id, "approved");
    const sent = await client.callTool({ name: "connectors__await_approval", arguments: { id } });
    assert.equal(JSON.parse(textOf(sent)).sent, true, textOf(sent));
    assert.match(Buffer.from(google.sent.at(-1)!.raw, "base64url").toString("utf8"), /Content-ID: <portal>/);
    await client.close();
  });

  it("asks before calendar changes that reach guests, and not otherwise", async () => {
    const client = await legacyClient(gateway, "codex");
    const events = JSON.parse(
      textOf(await client.callTool({ name: "gcal__list_events", arguments: { query: "plan", timeMin: "2026-11-01T00:00:00Z" } })),
    );
    assert.equal(events.events.length, 2);
    assert.equal(google.eventQueries.at(-1)!.get("q"), "plan");
    assert.equal(google.eventQueries.at(-1)!.get("singleEvents"), "true");

    const solo = await client.callTool({
      name: "gcal__create_event",
      arguments: { summary: "Gym", start: "2026-11-04T07:00:00+08:00", end: "2026-11-04T08:00:00+08:00" },
    });
    assert.equal(JSON.parse(textOf(solo)).summary, "Gym");

    const withGuests = await client.callTool({
      name: "gcal__create_event",
      arguments: { summary: "Coffee", start: "2026-11-05", end: "2026-11-06", attendees: ["ann@example.com"] },
    });
    assert.match(textOf(withGuests), /Waiting for Sam/);

    // e2 has a guest: changing it without naming the attendees is refused...
    const sneaky = await client.callTool({ name: "gcal__update_event", arguments: { eventId: "e2", summary: "Moved" } });
    assert.equal(sneaky.isError, true);
    assert.match(textOf(sneaky), /This event has guests \(ann@example\.com\)/);
    assert.equal(google.patches.length, 0);
    // ...and naming them brings the change to Sam.
    const named = await client.callTool({
      name: "gcal__update_event",
      arguments: { eventId: "e2", summary: "Moved", attendees: ["ann@example.com"] },
    });
    assert.match(textOf(named), /Waiting for Sam/);
    const id = /id (ap_[A-Za-z0-9_-]+)/.exec(textOf(named))![1]!;
    gateway.approvals.decide(id, "approved");
    await client.callTool({ name: "connectors__await_approval", arguments: { id } });
    assert.equal(google.patches.length, 1);
    assert.equal(google.patches[0]!.sendUpdates, "all");
    // Sam's own entry stays on the guest list.
    assert.deepEqual(
      google.patches[0]!.body.attendees!.map((attendee) => attendee.email),
      [FAKE_EMAIL, "ann@example.com"],
    );

    // An event without guests changes straight away.
    const focus = await client.callTool({ name: "gcal__update_event", arguments: { eventId: "e1", summary: "Deep work" } });
    assert.equal(JSON.parse(textOf(focus)).summary, "Deep work");
    assert.equal(google.patches[1]!.sendUpdates, "none");
    await client.close();
  });

  it("switches an event between all day and a time, both ways", async () => {
    const client = await legacyClient(gateway, "codex");
    const created = await client.callTool({
      name: "gcal__create_event",
      arguments: { summary: "Errands", start: "2026-11-26", end: "2026-11-27" },
    });
    const eventId = JSON.parse(textOf(created)).eventId as string;

    const timed = await client.callTool({
      name: "gcal__update_event",
      arguments: { eventId, start: "2026-11-26T16:00:00+08:00", end: "2026-11-26T18:00:00+08:00", timeZone: "Australia/Perth" },
    });
    assert.equal(timed.isError, undefined, textOf(timed));
    assert.deepEqual(google.events.get(eventId)!.start, { dateTime: "2026-11-26T16:00:00+08:00", timeZone: "Australia/Perth" });
    assert.deepEqual(google.events.get(eventId)!.end, { dateTime: "2026-11-26T18:00:00+08:00", timeZone: "Australia/Perth" });

    const allDay = await client.callTool({ name: "gcal__update_event", arguments: { eventId, start: "2026-11-27", end: "2026-11-28" } });
    assert.equal(allDay.isError, undefined, textOf(allDay));
    assert.deepEqual(google.events.get(eventId)!.start, { date: "2026-11-27" });
    assert.deepEqual(google.events.get(eventId)!.end, { date: "2026-11-28" });
    assert.equal(JSON.parse(textOf(allDay)).allDay, true);
    await client.close();
  });

  it("makes events repeat, giving one with a time the calendar's time zone", async () => {
    const client = await legacyClient(gateway, "codex");
    const tools = (await client.listTools()).tools;
    for (const name of ["gcal__create_event", "gcal__update_event"]) {
      const schema = tools.find((tool) => tool.name === name)!.inputSchema as { properties: Record<string, { type: string }> };
      assert.equal(schema.properties.recurrence?.type, "array");
    }
    const create = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "gcal__create_event", arguments: { summary: "Rent", ...args } });
      assert.equal(result.isError, undefined, textOf(result));
      const eventId = JSON.parse(textOf(result)).eventId as string;
      return { result: JSON.parse(textOf(result)), stored: google.events.get(eventId)!, eventId };
    };
    const update = (args: Record<string, unknown>) => client.callTool({ name: "gcal__update_event", arguments: args });

    // All day, monthly on the 4th: no time zone needed.
    const monthly = await create({ start: "2026-12-04", end: "2026-12-05", recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=4"] });
    assert.deepEqual(monthly.stored.start, { date: "2026-12-04" });
    assert.deepEqual(monthly.stored.recurrence, ["RRULE:FREQ=MONTHLY;BYMONTHDAY=4"]);
    assert.deepEqual(monthly.result.recurrence, ["RRULE:FREQ=MONTHLY;BYMONTHDAY=4"]);

    // A time with an offset and no timeZone gets the calendar's; a given one is kept.
    const weekly = await create({
      start: "2026-12-07T09:00:00+00:00",
      end: "2026-12-07T09:30:00+00:00",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE;TZID=Europe/Lisbon:20261228T090000"],
    });
    assert.deepEqual(weekly.stored.start, { dateTime: "2026-12-07T09:00:00+00:00", timeZone: "Europe/Lisbon" });
    assert.deepEqual(weekly.stored.end, { dateTime: "2026-12-07T09:30:00+00:00", timeZone: "Europe/Lisbon" });
    const perth = await create({
      start: "2026-12-07T09:00:00",
      end: "2026-12-07T10:00:00",
      timeZone: "Australia/Perth",
      recurrence: ["RRULE:FREQ=DAILY;COUNT=5"],
    });
    assert.equal(perth.stored.start!.timeZone, "Australia/Perth");

    // A one-off event still needs no time zone.
    const once = await create({ start: "2026-12-08T09:00:00+00:00", end: "2026-12-08T10:00:00+00:00" });
    assert.deepEqual(once.stored.start, { dateTime: "2026-12-08T09:00:00+00:00" });
    assert.equal(once.stored.recurrence, undefined);

    // Making it repeat later adds the time zone it lacks, the given one first.
    const repeated = await update({ eventId: once.eventId, recurrence: ["RRULE:FREQ=WEEKLY"], timeZone: "Australia/Perth" });
    assert.equal(repeated.isError, undefined, textOf(repeated));
    assert.deepEqual(google.patches.at(-1)!.body, {
      recurrence: ["RRULE:FREQ=WEEKLY"],
      start: { timeZone: "Australia/Perth" },
      end: { timeZone: "Australia/Perth" },
    });
    assert.deepEqual(once.stored.start, { dateTime: "2026-12-08T09:00:00+00:00", timeZone: "Australia/Perth" });
    const another = await create({ start: "2026-12-09T09:00:00+00:00", end: "2026-12-09T10:00:00+00:00" });
    assert.equal((await update({ eventId: another.eventId, recurrence: ["RRULE:FREQ=WEEKLY"] })).isError, undefined);
    assert.equal(another.stored.start!.timeZone, "Europe/Lisbon");
    // An event that already has one keeps it.
    assert.equal((await update({ eventId: weekly.eventId, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"] })).isError, undefined);
    assert.deepEqual(google.patches.at(-1)!.body, { recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"] });

    // Anything that isn't an RFC 5545 line, or an empty list, is refused before Google.
    const patches = google.patches.length;
    const bare = await update({ eventId: monthly.eventId, recurrence: ["FREQ=MONTHLY"] });
    assert.equal(bare.isError, true);
    assert.match(textOf(bare), /recurrence lines start with RRULE:/);
    const empty = await update({ eventId: monthly.eventId, recurrence: [] });
    assert.equal(empty.isError, true);
    assert.equal(google.patches.length, patches);
    await client.close();
  });

  it("refreshes the access token when it expires or Google refuses it", async () => {
    const client = await legacyClient(gateway, "codex");
    const before = google.stats.refreshes;
    google.expireAccessTokens();
    // Expired by Google's clock but not ours: the server gets a 401 and the gateway retries once.
    const first = await client.callTool({ name: "gmail__list_labels", arguments: {} });
    assert.equal(first.isError, undefined, textOf(first));
    assert.equal(google.stats.refreshes, before + 1);

    // Expired by our clock: refreshed before the call, once for parallel calls.
    const file = JSON.parse(readFileSync(tokenFile(), "utf8"));
    writeFileSync(tokenFile(), JSON.stringify({ ...file, expiresAt: 0 }), { mode: 0o600 });
    const results = await Promise.all(
      [1, 2, 3].map(() => client.callTool({ name: "gcal__list_calendars", arguments: {} })),
    );
    for (const result of results) assert.equal(result.isError, undefined, textOf(result));
    assert.equal(google.stats.refreshes, before + 2);
    await client.close();
  });

  it("signs both services out when Google refuses the refresh token, and keeps the others going", async () => {
    google.revokeRefreshTokens();
    const client = await legacyClient(gateway, "codex");
    const result = await client.callTool({ name: "gmail__list_labels", arguments: {} });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /Gmail \(personal\) needs signing in again\. Ask Sam to open .*\/admin\/connect\/gmail/);
    assert.equal(state("gmail"), "needs_sign_in");
    assert.equal(state("gcal"), "needs_sign_in");
    assert.ok(!existsSync(tokenFile()));
    const statuses = await health();
    assert.equal(statuses.gcal!.state, "signed_out");
    assert.equal(statuses.gcal!.message, "Google sign-in expired or was revoked. Connect again.");
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes("gmail__sign_in") && names.includes("gcal__sign_in"));
    assert.ok(!names.includes("gmail__list_labels"));
    assert.match(
      textOf(await client.callTool({ name: "gcal__sign_in", arguments: {} })),
      /Google Calendar \(personal\) is signed out.*admin\/connect\/gcal/,
    );
    assert.equal(textOf(await client.callTool({ name: "fake__echo", arguments: { text: "ok" } })), "stdio echo: ok");
    await client.close();
  });

  it("keeps a service signed out when Sam doesn't grant its scopes", async () => {
    google.grantOnly = ["openid", "email", ...GMAIL_SCOPES];
    try {
      await signIn("gcal");
    } finally {
      google.grantOnly = undefined;
    }
    assert.equal(state("gmail"), "ready");
    assert.equal(state("gcal"), "needs_sign_in");
    assert.equal((await health()).gcal!.message, "Google didn't grant access to Google Calendar. Connect again and allow it.");
  });

  it("signs both out on Disconnect, and goes back to needing setup without the client", async () => {
    await signIn("gcal");
    assert.equal(state("gcal"), "ready");
    const csrf = /action="\/admin\/upstreams\/gcal\/disconnect">\s*<input type="hidden" name="csrf" value="([^"]+)"/.exec(
      await (await fetch(`${gateway.url}/admin/connect/gcal`, { headers: adminHeaders() })).text(),
    )![1]!;
    assert.equal((await postForm(`${gateway.url}/admin/upstreams/gcal/disconnect`, { csrf })).status, 303);
    assert.equal(state("gmail"), "needs_sign_in");
    assert.equal(state("gcal"), "needs_sign_in");
    assert.ok(!existsSync(tokenFile()));

    rmSync(clientFile());
    await gateway.manager.get("gmail")!.connect();
    assert.equal(state("gmail"), "needs_setup");
  });
});

describe("a Google token refresh racing other changes", () => {
  let gateway: Gateway;
  let google: FakeGoogle;

  before(async () => {
    google = await startFakeGoogle();
    gateway = await startGateway({
      upstreams: [
        { id: "gmail", title: "Gmail (personal)", prefix: "gmail", type: "google", service: "gmail", account: "google" },
        {
          id: "gcal",
          title: "Google Calendar (personal)",
          prefix: "gcal",
          type: "google",
          service: "calendar",
          account: "google",
          enabled: false,
        },
      ],
      policy,
      server: { googleEndpoints: google.endpoints, googleApiBase: google.url },
      beforeStart(layout) {
        mkdirSync(layout.clientsDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(layout.clientsDir, "google.json"), JSON.stringify(FAKE_CLIENT), { mode: 0o600 });
      },
    });
  });

  after(async () => {
    await gateway?.close();
    await google?.close();
  });

  const tokenFile = () => join(gateway.layout.oauthDir, "google.json");
  const gmail = () => gateway.manager.get("gmail")!;

  async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async function signIn(): Promise<void> {
    const csrf = await csrfFrom(`${gateway.url}/admin/connect/gmail`);
    const start = await postForm(`${gateway.url}/admin/upstreams/gmail/connect`, { csrf });
    const consent = await fetch(start.headers.get("location")!, { redirect: "manual" });
    const done = await fetch(consent.headers.get("location")!, { headers: adminHeaders(), redirect: "manual" });
    assert.equal(done.headers.get("location"), "/admin?connected=gmail");
    assert.equal(gmail().state, "ready");
  }

  /** Expires the access token by the gateway's clock, so the next call refreshes it first. */
  function expireOurToken(): void {
    const file = JSON.parse(readFileSync(tokenFile(), "utf8"));
    writeFileSync(tokenFile(), JSON.stringify({ ...file, expiresAt: 0 }), { mode: 0o600 });
  }

  /** Starts a gmail call that waits on a held refresh, runs `meanwhile`, then lets the refresh finish. */
  async function callDuringRefresh(meanwhile: () => Promise<void>): Promise<{ isError?: unknown }> {
    const client = await legacyClient(gateway, "codex");
    expireOurToken();
    const hold = google.holdRefreshes();
    const call = client.callTool({ name: "gmail__list_labels", arguments: {} });
    await hold.arrived;
    try {
      await meanwhile();
    } finally {
      hold.release();
    }
    const result = (await call) as { isError?: unknown };
    await client.close();
    return result;
  }

  it("carries on with a call whose server restarted while its token was refreshing", async () => {
    await signIn();
    const result = await callDuringRefresh(async () => {
      void gmail().connect();
    });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(gmail().state, "ready");
  });

  it("carries on with a call whose server exited while its token was refreshing", async () => {
    await signIn();
    const result = await callDuringRefresh(async () => {
      const pid = (gmail() as unknown as { client: { transport: { pid: number } } }).client.transport.pid;
      process.kill(pid);
      await until(() => gmail().state === "error");
    });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(gmail().state, "ready");
  });

  it("doesn't write a refresh that finishes after Disconnect back to disk", async () => {
    await signIn();
    const result = await callDuringRefresh(() => gmail().disconnect());
    assert.ok(!existsSync(tokenFile()), "the stale refresh wrote tokens back");
    assert.match(textOf(result), /Gmail \(personal\) needs signing in again/);
    assert.equal(gmail().state, "needs_sign_in");
  });

  it("doesn't sign out a new sign-in when Google refuses a refresh started before it", async () => {
    await signIn();
    const result = await callDuringRefresh(async () => {
      // Signing in again can revoke the old refresh token.
      google.revokeRefreshTokens();
      await signIn();
    });
    assert.ok(existsSync(tokenFile()), "the new sign-in was signed out");
    assert.equal(gmail().state, "ready");
    assert.equal(result.isError, undefined, textOf(result));
  });

  it("stays signed out when the account signs out while a reconnect closes the old server", async () => {
    await signIn();
    const connecting = gmail().connect();
    await gmail().disconnect();
    await connecting;
    assert.equal(gmail().state, "needs_sign_in");
  });

  it("leaves a turned-off service on the account alone when the account signs out", async () => {
    await signIn();
    await gmail().disconnect();
    assert.equal(gmail().state, "needs_sign_in");
    assert.equal(gateway.manager.get("gcal")!.state, "disabled");
    const health = (await (await fetch(`${gateway.url}/health`)).json()) as { upstreams: Record<string, Status> };
    assert.equal(health.upstreams.gcal!.state, "disabled");
  });
});
