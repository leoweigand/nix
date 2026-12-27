import { test } from "node:test";
import assert from "node:assert/strict";
import { formatEmail, type Email } from "./email.ts";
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
    transport: "email",
    to: "leo",
    subject: "Books",
    message: "Ready",
  });
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { transport: "email", to: "leo" });
  assert.deepEqual(messages, [
    { to: "reader@example.org", subject: "Books", message: "Ready" },
  ]);
  assert.equal(
    (await post({ transport: "email", message: "Status" })).status,
    201,
  );
  assert.equal(messages[1].subject, "LeoLab notification");
  assert.equal(calls.length, 0);
  assert.equal(contexts.length, 0);
  const telegram = await post({
    transport: "telegram",
    to: "leo",
    message: "Ready",
  });
  assert.deepEqual(await telegram.json(), { to: "leo", message_id: 123 });
  assert.equal(calls.length, 1);
  assert.equal(messages.length, 2);
});

test("reject unknown transports, raw addresses, header injection and unavailable routes", async () => {
  const { messages, post, calls } = fixture();
  for (const fields of [
    { transport: "sms" },
    { transport: null },
    { subject: "email only" },
    { transport: "email", subject: 42 },
    { transport: "email", subject: "Hi\r\nBcc: other@example.org" },
    { transport: "email", subject: "x".repeat(201) },
    { transport: "email", to: "other@example.org" },
    { transport: "email", from: "spoof@example.org" },
  ]) {
    assert.equal((await post({ ...fields, message: "test" })).status, 400);
  }
  for (const fields of [
    { transport: "email", to: "group" },
    { to: "mail" },
    { transport: "email", to: "missing" },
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
    const response = await post({ message: "hello", transport: "email" });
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
  const [headers, body] = formatted.split("\r\n\r\n");
  assert.ok(!headers.includes("Bcc:"));
  const words = [...headers.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)];
  assert.ok(words.every((m) => m[0].length <= 75));
  assert.equal(
    words.map((m) => Buffer.from(m[1], "base64").toString()).join(""),
    subject,
  );
  assert.equal(
    Buffer.from(body, "base64").toString(),
    "Hi\r\n.\r\nBcc: other@example.org",
  );
});
