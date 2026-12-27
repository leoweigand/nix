import { test } from "node:test";
import assert from "node:assert/strict";
import { emailHtml, formatEmail, type Email } from "./email.ts";
import { createHandler, loadConfig } from "./notification-gateway.ts";

const env = {
  TELEGRAM_BOT_TOKEN: "test",
  TELEGRAM_WEBHOOK_SECRET: "test",
  TELEGRAM_WEBHOOK_URL: "https://example.org/hook",
  TELEGRAM_DESTINATIONS: "leo:42,group:-123",
  EMAIL_DESTINATIONS: "leo:reader@example.org,mail:mail@example.org",
};

function fixture(send?: (email: Email) => Promise<boolean>) {
  const messages: Email[] = [];
  const calls: string[] = [];
  const contexts: unknown[] = [];
  const handle = createHandler(loadConfig(env), {
    fetch: async (url) => {
      calls.push(String(url));
      return Response.json({ ok: true, result: { message_id: 123 } });
    },
    log: { warn() {}, info() {}, error() {} },
    sendEmail:
      send ??
      (async (message) => {
        messages.push(message);
        return true;
      }),
    recordContext: (event) => contexts.push(event),
  });
  const post = (body: unknown) =>
    handle(
      new Request("http://gateway/v1/notifications", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  return { post, messages, calls, contexts };
}

test("one receiver can select email or Telegram without cross-posting", async () => {
  const { messages, post, calls, contexts } = fixture();
  const r = await post({
    channel: "email",
    to: "leo",
    subject: "Books",
    message: "Ready",
  });
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { channel: "email", to: "leo" });
  assert.deepEqual(messages, [
    {
      to: "reader@example.org",
      format: "text",
      subject: "Books",
      message: "Ready",
    },
  ]);
  assert.equal(
    (await post({ channel: "email", message: "Status" })).status,
    201,
  );
  assert.equal(messages[1].subject, "LeoLab notification");
  assert.equal(calls.length, 0);
  assert.equal(contexts.length, 0);
  const telegram = await post({
    channel: "telegram",
    to: "leo",
    message: "Ready",
  });
  assert.deepEqual(await telegram.json(), { to: "leo", message_id: 123 });
  assert.equal(calls.length, 1);
  assert.equal(messages.length, 2);
});

test("reject unknown channels, raw addresses, header injection and unavailable routes", async () => {
  const { messages, post, calls } = fixture();
  for (const fields of [
    { channel: "sms" },
    { transport: "email" },
    { format: null },
    { format: "html" },
    { channel: null },
    { subject: "email only" },
    { channel: "email", subject: 42 },
    { channel: "email", subject: "Hi\r\nBcc: other@example.org" },
    { channel: "email", subject: "x".repeat(201) },
    { channel: "email", to: "other@example.org" },
    { channel: "email", from: "spoof@example.org" },
  ]) {
    assert.equal((await post({ ...fields, message: "test" })).status, 400);
  }
  for (const fields of [
    { channel: "email", to: "group" },
    { to: "mail" },
    { channel: "email", to: "missing" },
  ]) {
    assert.equal((await post({ ...fields, message: "test" })).status, 503);
  }
  assert.equal(calls.length + messages.length, 0);
});
test("SMTP failures return 502 without leaking details or retrying via Telegram", async () => {
  for (const send of [
    async () => false,
    async () => {
      throw new Error("sensitive");
    },
  ]) {
    const { post, calls } = fixture(send);
    const response = await post({ message: "hello", channel: "email" });
    assert.equal(response.status, 502);
    assert.equal(await response.text(), "");
    assert.equal(calls.length, 0);
  }
});
test("destination config rejects duplicate routes and malformed email", () => {
  for (const value of [
    "leo:a@example.org,leo:b@example.org",
    "leo:a@example.org,other:a@example.org",
    "leo:bogus",
    "leo:a@example.org\nBcc: x@example.org",
  ]) {
    assert.throws(() => loadConfig({ ...env, EMAIL_DESTINATIONS: value }));
  }
});
test("MIME folds Unicode subjects and preserves plain text without extra headers", () => {
  const subject = "📚 Été ".repeat(20);
  const formatted = formatEmail(
    { to: "a@example.org", subject, message: "Hi\n.\nBcc: other@example.org" },
    "notifications@example.org",
  );
  const [headers, , body] = formatted.split("\r\n\r\n");
  assert.equal(
    headers.split("\r\n")[0],
    "From: LeoLab <notifications@example.org>",
  );
  assert.ok(!headers.includes("Bcc:"));
  const words = [...headers.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)];
  assert.ok(words.every((m) => m[0].length <= 75));
  assert.equal(
    words.map((m) => Buffer.from(m[1], "base64").toString()).join(""),
    subject,
  );
  assert.equal(
    Buffer.from(body.split("\r\n--")[0], "base64").toString(),
    "Hi\r\n.\r\nBcc: other@example.org",
  );
});

test("Markdown mail has a source fallback and a framed, escaped HTML part", async () => {
  const { messages, post } = fixture();
  const message =
    "**Ready**\n\n- One\n- Two\n\n[See report](https://example.org/a?x=1&y=2)\n\n<script>alert(1)</script>";
  assert.equal(
    (
      await post({
        channel: "email",
        format: "markdown",
        subject: "A < B",
        message,
      })
    ).status,
    201,
  );
  const raw = formatEmail(messages[0], "test@example.org");
  assert.match(raw, /multipart\/alternative/);
  const parts = raw.split("--=_leolab_notification");
  assert.equal(parts[3], "--\r\n");
  const [plain, html] = parts
    .slice(1, 3)
    .map((p) =>
      Buffer.from(p.split("\r\n\r\n")[1], "base64")
        .toString()
        .replaceAll("\r\n", "\n"),
    );
  assert.equal(plain, message);
  for (const fragment of [
    "LeoLab",
    "A &lt; B",
    "<strong>Ready</strong>",
    "max-width:580px",
    'opacity:0;">Ready One Two See report',
    "<ul><li>One</li><li>Two</li></ul>",
    'href="https://example.org/a?x=1&amp;y=2"',
    "&lt;script&gt;",
  ])
    assert.ok(html.includes(fragment), fragment);
  assert.ok(!html.includes("<script>"));
});

test("template substitution preserves literal placeholders and escapes plain text", () => {
  const html = emailHtml({
    to: "a@example.org",
    subject: "{{content}} $& <title>",
    message: "{{footer}} <script> **plain**",
  });
  assert.ok(html.includes("<title>{{content}} $&amp; &lt;title&gt;</title>"));
  assert.ok(html.includes("{{footer}} &lt;script&gt; **plain**"));
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("Homelab notifications · Picard"));
});

test("email Markdown uses the template's typography", () => {
  const html = emailHtml({
    to: "a@example.org",
    subject: "Test",
    format: "markdown",
    message: "## Status\n\n> Ready\n\n---\n\n```\na < b\n```",
  });
  for (const part of [
    "<h2>Status</h2>",
    "<blockquote><p>Ready</p></blockquote>",
    "<hr>",
    "<pre><code>a &lt; b</code></pre>",
  ])
    assert.ok(html.includes(part), part);
});
