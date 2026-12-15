import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendVoice, voicePrompt, speech } from "./voice.ts";
const job = {
  id: 1,
  chatId: "-123",
  senderId: "123",
  destination: "group",
  text: "@lab_bot /voice hello",
  messageId: 12,
  topicId: 9,
};
test("only explicit sender instructions opt in", () => {
  assert.equal(voicePrompt(job, "lab_bot"), "hello");
  assert.equal(voicePrompt({ ...job, id: "choice-123" }, "lab_bot"), undefined);
  assert.equal(
    voicePrompt({ ...job, text: "/voice@other_bot hello" }, "lab_bot"),
    undefined,
  );
  assert.equal(
    voicePrompt({ ...job, text: "Don't reply with a voice note." }),
    undefined,
  );
  assert.equal(
    voicePrompt({
      ...job,
      text: "What time is it? Answer as a voice message.",
    }),
    "What time is it",
  );
});
test("speech uses the free model and sends only audio and routing to the gateway", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "assistant-voice-"));
  const previous = process.env.CREDENTIALS_DIRECTORY;
  t.after(async () => {
    if (previous === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = previous;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.CREDENTIALS_DIRECTORY = dir;
  await writeFile(join(dir, "fish-api-key"), "test-key\n");
  const calls: string[] = [];
  await sendVoice(job, "Hello", "secret", async (url, init) => {
    calls.push(String(url));
    const headers = new Headers(init?.headers);
    if (calls.length === 1) {
      assert.equal(headers.get("authorization"), "Bearer test-key");
      assert.equal(headers.get("model"), "s3-pro-free");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        text: "Hello",
        format: "mp3",
        reference_id: "933563129e564b19a115bedd57b7406a",
      });
      return new Response("audio", {
        headers: { "content-type": "audio/mpeg" },
      });
    }
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("x-topic-id"), "9");
    assert.equal(headers.get("x-message-id"), "12");
    assert.equal(headers.get("x-assistant-secret"), "secret");
    assert(init?.body instanceof FormData);
    assert.equal(init.body.get("to"), "group");
    assert.equal(await (init.body.get("voice") as File).text(), "audio");
    return new Response(null, { status: 201 });
  });
  assert.deepEqual(calls, [
    "https://api.fish.audio/v1/tts",
    "http://127.0.0.1:9087/v1/assistant-voice",
  ]);
  await assert.rejects(
    speech("test", async () => Response.json({ error: "failed" })),
  );
});
