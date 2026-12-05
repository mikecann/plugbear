import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { MAX_ATTACHMENT_BYTES, UPLOAD_TTL_MS, saveUpload } from "../uploads.ts";

import { ArgError, type ToolContext, type ToolDef, addressList, googleUrls } from "./api.ts";
import { calendarTools, eventTime } from "./calendar.ts";
import {
  attachmentsFrom,
  buildRawMessage,
  encodeHeader,
  gmailTools,
  htmlToText,
  messageContent,
  setMailWaitCheckMs,
} from "./gmail.ts";

const decode = (raw: string) => Buffer.from(raw, "base64url").toString("utf8");

/** A tiny stand-in for Google's APIs on loopback: answer(method, path, body) gives the status and JSON. */
async function tinyGoogle(answer: (method: string, path: string, body: unknown, query?: URLSearchParams) => [number, unknown]) {
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk: Buffer) => (text += chunk));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const [status, body] = answer(req.method!, url.pathname, text ? JSON.parse(text) : undefined, url.searchParams);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ctx: ToolContext = { token: "token", urls: googleUrls(`http://127.0.0.1:${(server.address() as AddressInfo).port}`) };
  return { ctx, close: () => server.close() };
}

const tool = (tools: ToolDef[], name: string) => tools.find((item) => item.name === name)!;

describe("Gmail messages", () => {
  it("builds a plain-text message with only the headers given", () => {
    const text = decode(buildRawMessage({ to: ["a@b.c", "Ann <ann@example.com>"], subject: "Hi", body: "One\nTwo" }));
    const [head, body] = text.split("\r\n\r\n");
    assert.equal(
      head,
      'To: a@b.c, Ann <ann@example.com>\r\nSubject: Hi\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64',
    );
    assert.equal(Buffer.from(body!.replace(/\r\n/g, ""), "base64").toString("utf8"), "One\r\nTwo");
  });

  it("encodes non-ASCII subjects as RFC 2047 words under the length limit", () => {
    const subject = "Café ☕ ".repeat(12);
    const encoded = encodeHeader(subject);
    for (const word of encoded.split("\r\n ")) {
      assert.match(word, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
      assert.ok(word.length <= 75, word);
    }
    const back = encoded
      .split("\r\n ")
      .map((word) => Buffer.from(word.slice(10, -2), "base64").toString("utf8"))
      .join("");
    assert.equal(back, subject);
    assert.equal(encodeHeader("Plain"), "Plain");
  });

  it("can't be given extra headers through a subject or an address", () => {
    const text = decode(buildRawMessage({ to: ["a@b.c"], subject: "Hi\r\nBcc: evil@x.y", body: "" }));
    assert.ok(!/^Bcc:/m.test(text));
    assert.throws(() => addressList({ to: ["a@b.c\r\nBcc: evil@x.y"] }, "to"), ArgError);
    assert.throws(() => addressList({ to: "not an address" }, "to"), ArgError);
    assert.deepEqual(addressList({ to: "a@b.c, d@e.f" }, "to"), ["a@b.c", "d@e.f"]);
  });

  it("reads the plain part, or the HTML as text, and lists attachments", () => {
    const b64 = (text: string) => Buffer.from(text).toString("base64url");
    const both = messageContent({
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/html", body: { data: b64("<p>html</p>") } },
        { mimeType: "text/plain", body: { data: b64("plain") } },
        { mimeType: "image/png", filename: "a.png", body: { attachmentId: "x", size: 5 } },
      ],
    });
    assert.equal(both.body, "plain");
    assert.deepEqual(both.attachments, [{ filename: "a.png", mimeType: "image/png", size: 5 }]);
    assert.equal(
      htmlToText("<style>p{}</style><p>Hi&nbsp;there &amp; you</p><p>Line&#33;<br>Next &#x263A;</p>"),
      "Hi there & you\nLine!\nNext ☺",
    );
  });

  it("leaves a numeric entity that isn't a real character as written", () => {
    assert.equal(htmlToText("a &#abc; &#99999999; &#x110000; b &#65;"), "a &#abc; &#99999999; &#x110000; b A");
  });

  it("reads hostile HTML quickly: unclosed tags and long runs of spaces", () => {
    // Each used to rescan to the end from every tag or space: minutes for one email.
    const quickly = (html: string, text: string) => {
      const started = Date.now();
      assert.equal(htmlToText(html), text);
      assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
    };
    quickly("<head>".repeat(50_000) + "Hi", "Hi");
    quickly("Hi <".repeat(100_000), "Hi <".repeat(100_000));
    quickly(`Hi${" ".repeat(300_000)}there`, `Hi${" ".repeat(300_000)}there`);
    // Closed blocks still go, whatever their case, and an unclosed one only loses its tag.
    assert.equal(htmlToText("<HEAD><title>x</title></head>A<script>1</SCRIPT>B<style>p{}"), "ABp{}");
    assert.equal(htmlToText("a<>b<<i>c \t\nd"), "a<>bc\nd");
  });
});

// Just enough MIME parsing to check what buildRawMessage nests where.
type Entity = { headers: Record<string, string>; body: string; parts: Entity[] };
function parseEntity(text: string): Entity {
  const split = text.indexOf("\r\n\r\n");
  const headers: Record<string, string> = {};
  for (const line of text.slice(0, split).replace(/\r\n /g, " ").split("\r\n")) {
    const colon = line.indexOf(":");
    headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
  }
  const body = text.slice(split + 4);
  const boundary = /boundary="([^"]+)"/.exec(headers["content-type"] ?? "")?.[1];
  const parts = boundary
    ? body
        .split(`--${boundary}--`)[0]!
        .split(`--${boundary}\r\n`)
        .slice(1)
        .map((part) => parseEntity(part.replace(/\r\n$/, "")))
    : [];
  return { headers, body, parts };
}
const decodedBody = (entity: Entity) => Buffer.from(entity.body.replace(/\r\n/g, ""), "base64");
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

describe("Gmail search", () => {
  it("skips a thread deleted between the search and reading it, and fails on any other error", async () => {
    let listed = [{ id: "t1", snippet: "One" }, { id: "gone", snippet: "Gone" }, { id: "t3", snippet: "Three" }];
    const google = await tinyGoogle((_method, path) => {
      if (path === "/gmail/v1/users/me/threads") return [200, { threads: listed }];
      const id = path.split("/").at(-1);
      if (id === "gone") return [404, { error: { message: "Requested entity was not found." } }];
      if (id === "broken") return [500, { error: { message: "Backend Error" } }];
      return [200, { id, messages: [] }];
    });
    try {
      const search = tool(gmailTools, "search_threads");
      const found = (await search.run({}, google.ctx)) as { threads: { threadId: string; snippet?: string }[] };
      assert.deepEqual(
        found.threads.map((thread) => [thread.threadId, thread.snippet]),
        [
          ["t1", "One"],
          ["t3", "Three"],
        ],
      );
      listed = [{ id: "t1", snippet: "One" }, { id: "broken", snippet: "Broken" }];
      await assert.rejects(search.run({}, google.ctx), /Google answered 500: Backend Error/);
    } finally {
      google.close();
    }
  });
});

describe("Gmail messages with HTML and attachments", () => {
  it("nests attachments, inline images and the two bodies the way Gmail does", () => {
    const raw = buildRawMessage({
      to: ["ana@example.com"],
      subject: "Portal",
      body: "See the screenshot.",
      htmlBody: '<p>See:</p><img src="cid:shot1">',
      attachments: [
        { filename: "portal.png", mimeType: "image/png", data: PNG, inline: true, contentId: "shot1" },
        { filename: "Résumé.pdf", mimeType: "application/pdf", data: Buffer.from("%PDF"), inline: false },
      ],
    });
    const top = parseEntity(Buffer.from(raw, "base64url").toString("utf8"));
    assert.match(top.headers["content-type"]!, /^multipart\/mixed; boundary="=_connectors_[0-9a-f]{24}"$/);
    assert.equal(top.headers.subject, "Portal");
    const [related, pdf] = top.parts;
    assert.match(related!.headers["content-type"]!, /^multipart\/related/);
    const [alternative, image] = related!.parts;
    assert.match(alternative!.headers["content-type"]!, /^multipart\/alternative/);
    const [plain, htmlPart] = alternative!.parts;
    assert.equal(plain!.headers["content-type"], 'text/plain; charset="UTF-8"');
    assert.equal(decodedBody(plain!).toString(), "See the screenshot.");
    assert.equal(htmlPart!.headers["content-type"], 'text/html; charset="UTF-8"');
    assert.equal(decodedBody(htmlPart!).toString(), '<p>See:</p><img src="cid:shot1">');
    assert.equal(image!.headers["content-type"], 'image/png; name="portal.png"');
    assert.equal(image!.headers["content-disposition"], 'inline; filename="portal.png"');
    assert.equal(image!.headers["content-id"], "<shot1>");
    assert.deepEqual(decodedBody(image!), PNG);
    assert.equal(pdf!.headers["content-disposition"], `attachment; filename="=?UTF-8?B?${Buffer.from("Résumé.pdf").toString("base64")}?="`);
    assert.equal(decodedBody(pdf!).toString(), "%PDF");
  });

  it("makes HTML alone a multipart/alternative, and leaves related and mixed out", () => {
    const top = parseEntity(
      Buffer.from(buildRawMessage({ to: ["a@b.c"], subject: "Hi", body: "Hi", htmlBody: "<b>Hi</b>" }), "base64url").toString("utf8"),
    );
    assert.match(top.headers["content-type"]!, /^multipart\/alternative/);
    assert.equal(top.parts.length, 2);
  });

  it("checks attachments and their cid: links before anything goes to Gmail", () => {
    const data = PNG.toString("base64");
    const bad = (args: Record<string, unknown>, message: RegExp) => assert.throws(() => attachmentsFrom(args), message);
    bad({ attachments: [{ filename: "a.png", data, inline: true }], htmlBody: "<img src='cid:a'>" }, /needs a contentId/);
    bad({ attachments: [{ filename: "a.png", data, inline: true, contentId: "a" }] }, /needs an htmlBody with <img src="cid:a">/);
    bad({ attachments: [{ filename: "a.png", data, inline: true, contentId: "a" }], htmlBody: "<img src='cid:b'>" }, /has no <img src="cid:a">/);
    bad({ htmlBody: '<img src="cid:x">' }, /uses cid:x, but there are no attachments/);
    bad({ attachments: [{ filename: "a.png", data, uploadId: "up_x" }] }, /exactly one of data or uploadId/);
    bad({ attachments: [{ filename: "a.png" }] }, /exactly one of data or uploadId/);
    bad({ attachments: [{ filename: 'a".png', data }] }, /can't contain quotes/);
    bad({ attachments: [{ filename: "a.png", data, path: "/etc/passwd" }] }, /unknown field: path/);
    bad({ attachments: [{ filename: "a.png", data: "not base64!" }] }, /must be base64/);
    bad({ attachments: [{ filename: "a.png", data, mimeType: "image/png\r\nBcc: x@y.z" }] }, /plain type\/subtype/);
    bad({ attachments: [{ filename: "a.png", data, contentId: "a>b" }] }, /contentId can only have/);
    const big = Buffer.alloc(MAX_ATTACHMENT_BYTES / 2 + 1).toString("base64");
    bad({ attachments: [{ filename: "a.bin", data: big }, { filename: "b.bin", data: big }] }, /over 3 MB, the limit/);
    bad({ attachments: [{ filename: "a.png", uploadId: "up_aaaaaaaaaaaaaaaaaaaaaa" }] }, /isn't an upload that's still here/);

    const [file] = attachmentsFrom({
      attachments: [{ filename: "Shot.PNG", data: `data:image/png;base64,${data}`, inline: true, contentId: "Shot1" }],
      htmlBody: '<img src="CID:shot1" alt="">',
    })!;
    assert.equal(file!.mimeType, "image/png");
    assert.deepEqual(file!.data, PNG);
  });

  it("loads an upload by id, with its name and type, until it expires", () => {
    const dir = mkdtempSync(join(tmpdir(), "connectors-uploads-"));
    try {
      const meta = saveUpload(dir, PNG, { filename: "portal.png", contentType: "image/png", agent: "codex" }, 1_000);
      const args = { attachments: [{ uploadId: meta.id, inline: true, contentId: "p" }], htmlBody: '<img src="cid:p">' };
      const [file] = attachmentsFrom(args, { uploadsDir: dir, now: 2_000 })!;
      assert.equal(file!.filename, "portal.png");
      assert.equal(file!.mimeType, "image/png");
      assert.deepEqual(file!.data, PNG);
      assert.throws(() => attachmentsFrom(args, { uploadsDir: dir, now: 1_000 + UPLOAD_TTL_MS }), /isn't an upload that's still here/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Calendar times", () => {
  it("treats a bare date as all day and anything else as a date and time", () => {
    assert.deepEqual(eventTime("2026-11-02", "start"), { date: "2026-11-02" });
    assert.deepEqual(eventTime("2026-11-02T09:30:00+00:00", "start"), { dateTime: "2026-11-02T09:30:00+00:00" });
    assert.deepEqual(eventTime("2026-11-02T09:30:00", "start", "Europe/Lisbon"), {
      dateTime: "2026-11-02T09:30:00",
      timeZone: "Europe/Lisbon",
    });
    assert.throws(() => eventTime("next tuesday", "start"), /start must be an RFC 3339/);
  });
});

describe("Calendar event changes", () => {
  it("keeps each named guest's own entry when update_event replaces the guest list", async () => {
    const sam = { email: "sam@example.com", self: true, organizer: true, responseStatus: "accepted" };
    const ann = { email: "ann@example.com", displayName: "Ann", responseStatus: "accepted", optional: true };
    const room = { email: "room@resource.example.com", resource: true, responseStatus: "accepted" };
    const event = {
      id: "e2",
      summary: "Planning",
      attendees: [sam, ann, { email: "bob@example.com", responseStatus: "declined" }, room],
    };
    const patches: { attendees?: unknown[] }[] = [];
    const google = await tinyGoogle((method, _path, body) => {
      if (method === "PATCH") patches.push(body as { attendees?: unknown[] });
      return [200, event];
    });
    try {
      await tool(calendarTools, "update_event").run(
        { eventId: "e2", start: "2026-11-04T09:00:00+00:00", attendees: ["SAM@example.com", "ann@example.com", "cat@example.com"] },
        google.ctx,
      );
      // Rooms stay, named guests keep their answers and names, new ones are added, and Bob (not named) goes.
      assert.deepEqual(patches[0]!.attendees, [room, sam, ann, { email: "cat@example.com" }]);
    } finally {
      google.close();
    }
  });
});

describe("Google API roots", () => {
  it("uses Google's hosts unless a test points them elsewhere", () => {
    assert.deepEqual(googleUrls(), {
      gmail: "https://gmail.googleapis.com/gmail/v1",
      calendar: "https://www.googleapis.com/calendar/v3",
    });
    assert.deepEqual(googleUrls("http://127.0.0.1:9/"), {
      gmail: "http://127.0.0.1:9/gmail/v1",
      calendar: "http://127.0.0.1:9/calendar/v3",
    });
  });
});

describe("Gmail wait_for_mail", () => {
  it("starts from now, answers at once when inbox mail arrived, waits otherwise, and starts again when the place is too old", async () => {
    setMailWaitCheckMs(20);
    let history: { history?: unknown[]; historyId: string } = { historyId: "101" };
    const asked: string[] = [];
    const google = await tinyGoogle((_method, path, _body, query) => {
      if (path === "/gmail/v1/users/me/profile") return [200, { historyId: "100" }];
      if (path === "/gmail/v1/users/me/history") {
        asked.push(String(query?.get("startHistoryId")));
        if (query?.get("startHistoryId") === "old") return [404, { error: { message: "Requested entity was not found." } }];
        assert.equal(query?.get("labelId"), "INBOX");
        assert.equal(query?.get("historyTypes"), "messageAdded");
        return [200, history];
      }
      return [404, {}];
    });
    try {
      const wait = tool(gmailTools, "wait_for_mail");
      assert.deepEqual(await wait.run({}, google.ctx), { historyId: "100", newMail: false });
      const started = Date.now();
      assert.deepEqual(await wait.run({ historyId: "100", waitSeconds: 0 }, google.ctx), { historyId: "101", newMail: false });
      assert.ok(Date.now() - started < 1000);
      setTimeout(() => (history = { historyId: "105", history: [{ messagesAdded: [{ message: { id: "m1" } }] }] }), 50);
      assert.deepEqual(await wait.run({ historyId: "101", waitSeconds: 5 }, google.ctx), { historyId: "105", newMail: true });
      assert.ok(asked.filter((id) => id === "101").length >= 2, "checked again while waiting");
      assert.deepEqual(await wait.run({ historyId: "old" }, google.ctx), { historyId: "100", newMail: true });
    } finally {
      google.close();
      setMailWaitCheckMs(5_000);
    }
  });
});

describe("Gmail label tools", () => {
  it("creates user labels idempotently (including emoji and colors) and handles 409 races", async () => {
    const labels: { id: string; name: string; type: string; color?: { backgroundColor: string; textColor: string } }[] = [
      { id: "INBOX", name: "INBOX", type: "system" },
    ];
    let raceOnce = true;
    const posted: Record<string, unknown>[] = [];
    const google = await tinyGoogle((method, path, body) => {
      if (path === "/gmail/v1/users/me/labels" && method === "GET") return [200, { labels }];
      if (path === "/gmail/v1/users/me/labels" && method === "POST") {
        const b = body as { name: string; color?: { backgroundColor: string; textColor: string } };
        posted.push(b);
        if (b.name === "🐻/Race" && raceOnce) {
          raceOnce = false;
          labels.push({ id: "Label_race", name: b.name, type: "user" });
          return [409, { error: { message: "Label name exists or conflicts" } }];
        }
        const created = { id: `Label_${labels.length}`, name: b.name, type: "user", ...(b.color ? { color: b.color } : {}) };
        labels.push(created);
        return [200, created];
      }
      return [404, {}];
    });
    try {
      const createLabel = tool(gmailTools, "create_label");
      const first = await createLabel.run({ name: "🐻/Handled", backgroundColor: "#b9e4d0", textColor: "#0b4f30" }, google.ctx);
      assert.deepEqual(first, { id: "Label_1", name: "🐻/Handled", type: "user", created: true });
      assert.deepEqual(posted[0]?.color, { backgroundColor: "#b9e4d0", textColor: "#0b4f30" });
      // Calling again with the same name returns the existing label without posting.
      const again = await createLabel.run({ name: "🐻/Handled" }, google.ctx);
      assert.deepEqual(again, { id: "Label_1", name: "🐻/Handled", type: "user", created: false });
      assert.equal(posted.length, 1);
      // A 409 conflict falls back to listing and returning the raced label.
      const raced = await createLabel.run({ name: "🐻/Race" }, google.ctx);
      assert.deepEqual(raced, { id: "Label_race", name: "🐻/Race", type: "user", created: false });
      // Rejects partial or invalid colors.
      await assert.rejects(() => createLabel.run({ name: "X", backgroundColor: "#b9e4d0" }, google.ctx), /together/);
      await assert.rejects(() => createLabel.run({ name: "X", backgroundColor: "green", textColor: "#000000" }, google.ctx), /hex/);
    } finally {
      google.close();
    }
  });

  it("updates a Gmail label in place and validates arguments", async () => {
    const patches: { path: string; body: unknown }[] = [];
    let denyScope = false;
    const google = await tinyGoogle((method, path, body) => {
      if (method === "PATCH" && path.startsWith("/gmail/v1/users/me/labels/")) {
        if (denyScope) return [403, { error: { message: "Request had insufficient authentication scopes." } }];
        patches.push({ path, body });
        const b = (body ?? {}) as { name?: string };
        return [200, { id: "Label_1", name: b.name ?? "🐻 Handled", type: "user" }];
      }
      return [404, {}];
    });
    try {
      const updateLabel = tool(gmailTools, "update_label");
      const res = await updateLabel.run(
        { labelId: "Label_1", name: "🐻 Handled", backgroundColor: "#b9e4d0", textColor: "#0b4f30" },
        google.ctx,
      );
      assert.deepEqual(res, { id: "Label_1", name: "🐻 Handled", type: "user" });
      assert.deepEqual(patches, [
        {
          path: "/gmail/v1/users/me/labels/Label_1",
          body: { name: "🐻 Handled", color: { backgroundColor: "#b9e4d0", textColor: "#0b4f30" } },
        },
      ]);
      await assert.rejects(() => updateLabel.run({ labelId: "Label_1" }, google.ctx), /at least one/i);
      await assert.rejects(() => updateLabel.run({ labelId: "Label_1", backgroundColor: "#b9e4d0" }, google.ctx), /together/);
      await assert.rejects(() => updateLabel.run({ labelId: "Label_1", name: "🐻 Handled", backgroundColor: " ", textColor: " " }, google.ctx), /hex/);
      await assert.rejects(() => updateLabel.run({ labelId: "Label_1", name: "🐻 Handled", backgroundColor: "", textColor: "" }, google.ctx), /hex/);
      await assert.rejects(() => updateLabel.run({ labelId: "Label_1", name: "", labelListVisibility: "labelHide" }, google.ctx), /one line/);
      await assert.rejects(() => updateLabel.run({ labelId: "Label_1", name: "a\nb" }, google.ctx), /one line/);
      denyScope = true;
      await assert.rejects(() => updateLabel.run({ labelId: "Label_1", name: "🐻 Handled" }, google.ctx), /Reconnect this Gmail account/);
    } finally {
      google.close();
    }
  });

  it("modifies thread labels, blocks TRASH/SPAM/DRAFT/SENT, and hints on 403 insufficient scope", async () => {
    const calls: { path: string; body: unknown }[] = [];
    let denyScope = false;
    const google = await tinyGoogle((method, path, body) => {
      if (method === "POST" && path.endsWith("/modify")) {
        if (denyScope) return [403, { error: { message: "Request had insufficient authentication scopes." } }];
        calls.push({ path, body });
        return [200, { id: "t1" }];
      }
      return [404, {}];
    });
    try {
      const modify = tool(gmailTools, "modify_thread_labels");
      const res = await modify.run({ threadId: "t1", addLabelIds: ["Label_1"], removeLabelIds: ["Label_2"] }, google.ctx);
      assert.deepEqual(res, { threadId: "t1", ok: true });
      assert.deepEqual(calls, [{ path: "/gmail/v1/users/me/threads/t1/modify", body: { addLabelIds: ["Label_1"], removeLabelIds: ["Label_2"] } }]);
      await assert.rejects(() => modify.run({ threadId: "t1" }, google.ctx), /at least one/i);
      await assert.rejects(() => modify.run({ threadId: "t1", addLabelIds: ["TRASH"] }, google.ctx), /cannot include system label/i);
      await assert.rejects(() => modify.run({ threadId: "t1", addLabelIds: ["spam"] }, google.ctx), /cannot include system label/i);
      await assert.rejects(() => modify.run({ threadId: "t1", removeLabelIds: ["SENT"] }, google.ctx), /cannot include system label/i);
      denyScope = true;
      await assert.rejects(() => modify.run({ threadId: "t1", addLabelIds: ["Label_1"] }, google.ctx), /Reconnect this Gmail account/);
    } finally {
      google.close();
    }
  });
});
