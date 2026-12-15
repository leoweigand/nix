import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox, type Job, type Policy } from "./inbox.ts";
import { Sessions, type SessionRef } from "./sessions.ts";
import type { ConversationMessage } from "./conversation.ts";
import { Worker } from "./worker.ts";
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "assistant-worker-test-"));
  const inbox = new Inbox(join(directory, "inbox"));
  const sessions = new Sessions(directory, () => ({
    system: "Test assistant",
    channel: "Plain text",
    channelName: "test",
  }));
  const policy: Policy = {
    ownerId: "123",
    destinations: new Map([
      ["leo", "123"],
      ["group", "-456"],
    ]),
    botUsername: "lab_bot",
  };
  let token: string | undefined;
  const messages: { endpoint: string; body: any }[] = [];
  const modelCalls: { job: ConversationMessage; token?: string }[] = [];
  let needsConnection = true;
  let writes = false;
  let react = false;
  const options = {
    secret: "test-secret",
    sessions,
    policy,
    inbox,
    connections: {
      begin: async (id: string) => {
        assert.equal(id, "123");
        return "https://auth.example/signin?state=private";
      },
      complete: async () => {
        token = "owner-token";
      },
      token: async (id: string) => {
        assert.equal(id, "123");
        return token;
      },
    },
    assistant: {
      answer: async (
        job: ConversationMessage,
        _ref: SessionRef,
        credential?: string,
        onWrite?: () => void,
        onReact?: (emoji: string) => Promise<void>,
      ) => {
        modelCalls.push({ job: { ...job }, token: credential });
        if (writes) onWrite?.();
        if (react) await onReact?.("👍");
        return {
          text: "Dune (2021), available",
          needsConnection: !credential && needsConnection,
        };
      },
    },
    gateway: async (endpoint: string, body: unknown) => {
      messages.push({ endpoint, body });
    },
    log: { info: () => {}, error: () => {} },
  };
  const job = (id: number, group = false): Job => ({
    id,
    chatId: group ? "-456" : "123",
    senderId: "123",
    destination: group ? "group" : "leo",
    text: group ? "@lab_bot look up Dune" : "look up Dune",
    messageId: id,
    ...(group ? { topicId: 9 } : {}),
  });
  return {
    options,
    inbox,
    sessions,
    messages,
    modelCalls,
    job,
    setToken: () => {
      token = "owner-token";
    },
    casual: () => {
      needsConnection = false;
    },
    write: () => {
      writes = true;
    },
    react: () => {
      react = true;
    },
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}
test("the reaction tool is bound to the incoming message and conversation", async () => {
  const f = fixture();
  try {
    f.casual();
    f.react();
    f.inbox.enqueue(f.job(7, true));
    await new Worker(f.options).drain();
    assert.deepEqual(
      f.messages.find((m) => m.endpoint === "/v1/reactions")?.body,
      {
        to: "group",
        message_id: 7,
        emoji: "👍",
      },
    );
  } finally {
    f.cleanup();
  }
});
test("button choices are bound to the owner and chat, expire, and accept only one selection", async () => {
  const f = fixture();
  try {
    const source = {
      ...f.job(21, true),
      done: true,
      buttons: [
        { label: "Select Dune (2021)", token: "abcdefghijklmnopqrstuvwx" },
        { label: "Select Dune (1984)", token: "zyxwvutsrqponmlkjihgfedc" },
      ],
      buttonsExpireAt: Date.now() + 60000,
    };
    f.inbox.enqueue(source);
    const worker = new Worker(f.options);
    worker.drain = async () => {};
    const press = (sender: number, chat: number, token: string) =>
      worker.handle(
        new Request("http://worker/inbox", {
          method: "POST",
          headers: { "x-assistant-secret": "test-secret" },
          body: JSON.stringify({
            update_id: 99,
            callback_query: {
              from: { id: sender },
              data: token,
              message: {
                message_id: 100,
                message_thread_id: 9,
                chat: { id: chat },
              },
            },
          }),
        }),
      );
    await press(999, -456, source.buttons[0].token);
    await press(123, -999, source.buttons[0].token);
    assert.equal(f.inbox.jobs().length, 1);
    await press(123, -456, source.buttons[0].token);
    await press(123, -456, source.buttons[1].token);
    assert.equal(f.inbox.jobs().length, 2);
    assert.equal(
      f.inbox.jobs().find((job) => job.id === "choice-21")?.text,
      "Select Dune (2021)",
    );
    assert(
      f.messages.some((m) =>
        String(m.body.message).includes("already been selected"),
      ),
    );
    f.inbox.save({ ...source, buttonsExpireAt: Date.now() - 1 });
    await press(123, -456, source.buttons[0].token);
    assert(f.messages.some((m) => String(m.body.message).includes("expired")));
    assert.equal(f.inbox.jobs().length, 2);
  } finally {
    f.cleanup();
  }
});
test("a media request gets a private group link, persists while waiting and resumes in its original group topic", async () => {
  const f = fixture();
  try {
    f.inbox.enqueue(f.job(1, true));
    await new Worker(f.options).drain();
    assert.equal(f.inbox.jobs()[0].waitingForAuth, true);
    const delivered = f.messages.filter(
      (message) =>
        message.endpoint !== "/v1/typing" &&
        !String(message.body.message).startsWith("🐾"),
    );
    assert.equal(delivered[0].body.to, "group");
    assert.equal(delivered[0].body.ephemeral_receiver, "123");
    assert.match(delivered[0].body.message, /state=private/);
    await new Worker(f.options).drain();
    assert.equal(f.modelCalls.length, 1);
    assert.equal(
      f.messages.filter(
        (message) =>
          message.endpoint !== "/v1/typing" &&
          !String(message.body.message).startsWith("🐾"),
      ).length,
      1,
    );
    const worker = new Worker(f.options);
    assert.equal(
      (
        await worker.handle(
          new Request(
            "https://webhooks.example/assistant/oauth/callback?state=test&code=test",
          ),
        )
      ).status,
      200,
    );
    // Callback dispatch is asynchronous; a later restart must also resume durably.
    while (worker.working)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await new Worker(f.options).drain();
    assert.equal(f.inbox.jobs()[0].done, true);
    assert.equal(f.modelCalls.at(-1)?.token, "owner-token");
    const result = f.messages.at(-1)!.body;
    assert.equal(result.to, "group");
    assert.equal(result.message_thread_id, 9);
    assert.equal(result.message_id, 1);
  } finally {
    f.cleanup();
  }
});
test("ordinary conversation needs no OAuth and explicit /connect sends a private link", async () => {
  const f = fixture();
  try {
    f.casual();
    f.inbox.enqueue({ ...f.job(1), text: "hello" });
    await new Worker(f.options).drain();
    assert.equal(f.inbox.jobs()[0].done, true);
    assert.equal(
      f.messages.some((m) => String(m.body.message).includes("state=private")),
      false,
    );
    f.inbox.enqueue({ ...f.job(2, true), text: "@lab_bot /connect" });
    await new Worker(f.options).drain();
    assert.equal(f.inbox.jobs()[1].done, true);
    assert.equal(
      f.messages
        .filter((m) => String(m.body.message).includes("state=private"))
        .at(-1)?.body.to,
      "group",
    );
    assert.equal(
      f.messages
        .filter((m) => String(m.body.message).includes("state=private"))
        .at(-1)?.body.ephemeral_receiver,
      "123",
    );
  } finally {
    f.cleanup();
  }
});
test("group OAuth falls back to a DM if Telegram rejects ephemeral delivery", async () => {
  const f = fixture();
  try {
    f.inbox.enqueue(f.job(4, true));
    const worker = new Worker({
      ...f.options,
      gateway: async (endpoint, body: any) => {
        if (body.ephemeral_receiver)
          throw new Error("Telegram rejected ephemeral message");
        await f.options.gateway(endpoint, body);
      },
    });
    await worker.drain();
    const link = f.messages.find((m) =>
      String(m.body.message).includes("state=private"),
    );
    assert.equal(link?.body.to, "leo");
    assert.equal(
      f.messages.some(
        (m) =>
          m.body.to === "group" &&
          String(m.body.message).includes("state=private"),
      ),
      false,
    );
    assert.equal(f.inbox.jobs()[0].waitingForAuth, true);
  } finally {
    f.cleanup();
  }
});
test("an interrupted media write is not replayed and a failed DM delivery retains the pending request", async () => {
  const f = fixture();
  try {
    f.inbox.enqueue({ ...f.job(1), writeAttempted: true });
    await new Worker(f.options).drain();
    assert.equal(f.modelCalls.length, 0);
    assert.match(
      f.messages.find((m) => String(m.body.message).includes("won't repeat"))!
        .body.message,
      /won't repeat/,
    );
    f.inbox.enqueue(f.job(2));
    const broken = {
      ...f.options,
      gateway: async (endpoint: string, body: any) => {
        if (String(body.message).includes("state=private"))
          throw new Error("offline");
        await f.options.gateway(endpoint, body);
      },
    };
    await new Worker(broken).drain();
    assert.equal(f.inbox.jobs()[1].done, undefined);
    assert.equal(f.inbox.jobs()[1].waitingForAuth, true);
    await new Worker(f.options).drain();
    assert.equal(f.inbox.jobs()[1].authNoticeSent, true);
  } finally {
    f.cleanup();
  }
});
test("unauthorized callbacks and inbox requests cannot reach inference or mutate the queue", async () => {
  const f = fixture();
  try {
    const worker = new Worker({
      ...f.options,
      connections: {
        ...f.options.connections,
        complete: async () => {
          throw new Error("invalid");
        },
      },
    });
    assert.equal(
      (
        await worker.handle(
          new Request("http://worker/inbox", { method: "POST", body: "{}" }),
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await worker.handle(
          new Request("http://worker/assistant/oauth/callback?state=forged"),
        )
      ).status,
      400,
    );
    assert.deepEqual(f.inbox.jobs(), []);
    assert.equal(f.modelCalls.length, 0);
  } finally {
    f.cleanup();
  }
});

test("notification ingestion never invokes the agent and /session reports the persistent counter", async () => {
  const f = fixture();
  try {
    const worker = new Worker(f.options);
    const response = await worker.handle(
      new Request("http://worker/inbox", {
        method: "POST",
        headers: { "x-assistant-secret": "test-secret" },
        body: JSON.stringify({
          type: "notification",
          chatId: "123",
          messageId: 70,
          text: "Backup failed",
          at: Date.now(),
        }),
      }),
    );
    assert.equal(response.status, 204);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await worker.drain();
    while (worker.working) await new Promise((r) => setTimeout(r, 5));
    assert.equal(f.modelCalls.length, 0);
    assert.match(f.sessions.status("123:0"), /Messages: 1\/20/);
    f.inbox.enqueue({ ...f.job(80), text: "/session" });
    await worker.drain();
    assert.equal(f.modelCalls.length, 0);
    assert.match(f.messages.at(-1)!.body.message, /Messages: 1\/20/);
  } finally {
    f.cleanup();
  }
});

test("notifications and resets proceed while a human request waits for OAuth, without moving the paused request", async () => {
  const f = fixture();
  try {
    f.inbox.enqueue(f.job(1));
    await new Worker(f.options).drain();
    const original = f.inbox.jobs()[0].session!;
    const notification = {
      ...f.job(2),
      id: "notification-123-2",
      kind: "notification" as const,
      message: {
        conversationId: "123:0",
        eventId: "notification-123-2",
        kind: "notification" as const,
        text: "Backup succeeded",
        author: "Backup",
        audience: "private" as const,
        at: Date.now(),
      },
    };
    f.inbox.enqueue(notification);
    await new Worker(f.options).drain();
    assert.equal(
      f.inbox.jobs().find((j) => j.id === notification.id)?.done,
      true,
    );
    assert.match(f.sessions.status("123:0"), /Messages: 2\/20/);
    f.inbox.enqueue({ ...f.job(3), text: "/clear" });
    await new Worker(f.options).drain();
    const fresh = f.sessions.select("123:0", Date.now());
    assert.notEqual(fresh.file, original.file);
    f.setToken();
    await new Worker(f.options).drain();
    assert.equal(f.inbox.jobs().find((j) => j.id === 1)?.done, true);
    assert.equal(
      f.inbox.jobs().find((j) => j.id === 1)?.session?.file,
      original.file,
    );
    assert.equal(f.sessions.select("123:0", Date.now()).file, fresh.file);
  } finally {
    f.cleanup();
  }
});

test("message-limit resets use a short context-cleared notice", async () => {
  const f = fixture();
  try {
    f.casual();
    for (let id = 200; id < 211; id++) {
      f.inbox.enqueue(f.job(id));
      await new Worker(f.options).drain();
    }
    assert.equal(
      f.messages.at(-1)?.body.message,
      "Context cleared (message limit reached)\n\nDune (2021), available",
    );
  } finally {
    f.cleanup();
  }
});

test("text answers fold the session notice into the answer without an automatic reaction", async () => {
  const f = fixture();
  try {
    f.casual();
    f.inbox.enqueue(f.job(90));
    await new Worker(f.options).drain();
    const replies = f.messages.filter(
      (m) => m.endpoint === "/v1/assistant-replies",
    );
    assert.equal(replies.length, 1);
    assert.match(replies[0].body.message, /^🐾\n\nDune/s);
    assert.equal(
      f.messages.some((m) => m.endpoint === "/v1/reactions"),
      false,
    );
    f.inbox.enqueue(f.job(91));
    await new Worker(f.options).drain();
    assert.equal(f.messages.at(-1)?.body.message, "Dune (2021), available");
  } finally {
    f.cleanup();
  }
});

test("slow answers keep typing without an automatic reaction", async () => {
  const f = fixture();
  try {
    f.inbox.enqueue(f.job(92, true));
    await new Worker({
      ...f.options,
      assistant: {
        answer: async () => {
          await new Promise((resolve) => setTimeout(resolve, 3100));
          return { text: "Ready", needsConnection: false };
        },
      },
    }).drain();
    assert.ok(f.messages.some((m) => m.endpoint === "/v1/typing"));
    assert.equal(
      f.messages.some((m) => m.endpoint === "/v1/reactions"),
      false,
    );
    assert.match(f.messages.at(-1)?.body.message, /Ready$/);
  } finally {
    f.cleanup();
  }
});

test("a reaction can be the whole response and leaves session notices for the next text answer", async () => {
  const f = fixture();
  try {
    f.inbox.enqueue(f.job(94));
    await new Worker({
      ...f.options,
      assistant: {
        answer: async (_message, _ref, _token, _onWrite, react) => {
          await react!("👍");
          return { text: "", needsConnection: false };
        },
      },
    }).drain();
    assert.equal(f.inbox.jobs()[0].done, true);
    assert.equal(
      f.messages.filter((m) => m.endpoint === "/v1/reactions").length,
      1,
    );
    assert.equal(
      f.messages.filter((m) => m.endpoint === "/v1/assistant-replies").length,
      0,
    );
    f.casual();
    f.inbox.enqueue(f.job(95));
    await new Worker(f.options).drain();
    assert.match(f.messages.at(-1)?.body.message, /^🐾\n\nDune/s);
  } finally {
    f.cleanup();
  }
});

test("card delivery resumes after a failure without repeating cards or invoking the model again", async () => {
  const f = fixture();
  try {
    f.inbox.enqueue(f.job(93));
    let calls = 0;
    let fail = true;
    const options = {
      ...f.options,
      assistant: {
        answer: async () => {
          calls++;
          return {
            text: "Two films",
            needsConnection: false,
            cards: [
              {
                text: "**Dune (2021)**\nA film.",
                poster: "https://image.tmdb.org/t/p/w500/one.jpg",
                buttons: [{ label: "Request Dune (2021)" }],
              },
              {
                text: "**Dune (1984)**\nAnother film.",
                buttons: [{ label: "Request Dune (1984)" }],
              },
            ],
          };
        },
      },
      gateway: async (endpoint: string, body: any) => {
        if (fail && String(body.message).includes("Another film"))
          throw new Error("offline");
        await f.options.gateway(endpoint, body);
      },
    };
    await new Worker(options).drain();
    assert.equal(f.inbox.jobs()[0].deliveredParts, 1);
    assert.match(f.sessions.status("123:0"), /Messages: 2\/20/);
    fail = false;
    await new Worker(options).drain();
    assert.equal(calls, 1);
    assert.equal(f.inbox.jobs()[0].done, true);
    const replies = f.messages.filter(
      (m) => m.endpoint === "/v1/assistant-replies",
    );
    assert.equal(replies.length, 2);
    assert.match(replies[0].body.message, /^🐾\n\n!\[Film poster\]/s);
    assert.equal(replies[1].body.message, "**Dune (1984)**\nAnother film.");
    assert.equal(replies[0].body.buttons.length, 1);
    assert.equal(replies[1].body.buttons.length, 1);
    assert.match(f.sessions.status("123:0"), /Messages: 3\/20/);
    assert.equal(f.inbox.jobs()[0].replyParts, undefined);

    const source = f.inbox.jobs()[0];
    const worker = new Worker(f.options);
    worker.drain = async () => {};
    const press = (token: string, sender = 123, chat = 123) =>
      worker.handle(
        new Request("http://worker/inbox", {
          method: "POST",
          headers: { "x-assistant-secret": "test-secret" },
          body: JSON.stringify({
            callback_query: {
              from: { id: sender },
              data: token,
              message: { message_id: 500, chat: { id: chat } },
            },
          }),
        }),
      );
    await press(source.buttons![0].token!, 999);
    await press(source.buttons![0].token!, 123, -456);
    assert.equal(f.inbox.jobs().length, 1);
    await press(source.buttons![0].token!);
    await press(source.buttons![1].token!);
    await press(source.buttons![0].token!);
    assert.equal(f.inbox.jobs().length, 3);
    assert.deepEqual(
      f.inbox
        .jobs()
        .slice(1)
        .map((j) => j.text),
      ["Request Dune (2021)", "Request Dune (1984)"],
    );
    source.buttonsExpireAt = Date.now() - 1;
    f.inbox.save(source);
    await press(source.buttons![1].token!);
    assert.equal(f.inbox.jobs().length, 3);
    assert.match(f.messages.at(-1)?.body.message, /expired/);
  } finally {
    f.cleanup();
  }
});

test("notification-created sessions announce context on the next answer without sending a standalone notice", async () => {
  const f = fixture();
  try {
    f.casual();
    f.inbox.enqueue({
      ...f.job(94),
      kind: "notification",
      message: {
        conversationId: "123:0",
        eventId: "notification-94",
        kind: "notification",
        text: "Backup succeeded",
        author: "Backup",
        audience: "private",
        at: Date.now(),
      },
    });
    await new Worker(f.options).drain();
    assert.equal(f.messages.length, 0);
    f.inbox.enqueue(f.job(95));
    await new Worker(f.options).drain();
    assert.match(f.messages.at(-1)?.body.message, /^🐾\n\nDune/s);
  } finally {
    f.cleanup();
  }
});

test("compaction notices are prepended once to the answer", async () => {
  const f = fixture();
  try {
    f.casual();
    const job = f.job(96);
    job.session = f.sessions.select("123:0", Date.now());
    f.sessions.record(job.session, {
      conversationId: "123:0",
      eventId: "setup",
      kind: "human",
      text: "hello",
      author: "Leo",
      audience: "private",
      at: Date.now(),
    });
    const manager = f.sessions.open(job.session);
    manager.appendCompaction(
      "Earlier context summary",
      manager.getEntries().at(-1)!.id,
      100,
    );
    f.inbox.enqueue(job);
    await new Worker(f.options).drain();
    const replies = f.messages.filter(
      (m) => m.endpoint === "/v1/assistant-replies",
    );
    assert.equal(replies.length, 1);
    assert.match(replies[0].body.message, /summarized\.\n\nDune/);
    f.inbox.enqueue(f.job(97));
    await new Worker(f.options).drain();
    assert.equal(f.messages.at(-1)?.body.message, "Dune (2021), available");
  } finally {
    f.cleanup();
  }
});

test("legacy session notices and explicit resets are not repeated on the next answer", async () => {
  const f = fixture();
  try {
    f.casual();
    const session = f.sessions.select("123:0", Date.now());
    f.sessions.record(session, {
      conversationId: "123:0",
      eventId: "legacy",
      kind: "human",
      text: "hello",
      author: "Leo",
      audience: "private",
      at: Date.now(),
    });
    f.inbox.enqueue({ ...f.job(99), session, done: true, noticeSent: true });
    f.inbox.enqueue(f.job(100));
    await new Worker(f.options).drain();
    assert.equal(f.messages.at(-1)?.body.message, "Dune (2021), available");
    f.inbox.enqueue({ ...f.job(101), text: "/clear" });
    await new Worker(f.options).drain();
    assert.equal(f.messages.at(-1)?.body.message, "Context cleared");
    f.inbox.enqueue(f.job(102));
    await new Worker(f.options).drain();
    assert.equal(f.messages.at(-1)?.body.message, "Dune (2021), available");
  } finally {
    f.cleanup();
  }
});

test("an interrupted home command keeps its target in recovery and never invokes inference", async () => {
  const f = fixture();
  try {
    f.inbox.enqueue({
      ...f.job(1),
      writeAttempted: true,
      writeOperation: {
        tool: "mcp__leolab__control_home_entities",
        entityIds: ["light.hall"],
        action: "turn_on",
      },
    });
    await new Worker(f.options).drain();
    assert.equal(f.modelCalls.length, 0);
    assert(
      f.messages.some(
        (m) =>
          String(m.body.message).includes("light.hall") &&
          String(m.body.message).includes("won't repeat"),
      ),
    );
  } finally {
    f.cleanup();
  }
});

test("attachment jobs stage once before inference and persist the caller-bound reference in context", async () => {
  const f = fixture();
  try {
    const token = `e30.${Buffer.from(JSON.stringify({ scope: "openid groups documents:ingest documents:read" })).toString("base64url")}.test`;
    const attachmentId = "7be0ab20-f426-4d86-bff9-2784ce0e879b";
    let staged = 0;
    const worker = new Worker({
      ...f.options,
      connections: { ...f.options.connections, token: async () => token },
      stageAttachment: async (job, credential) => {
        staged++;
        assert.equal(credential, token);
        assert.equal(job.attachment?.fileId, "telegram-file");
        return attachmentId;
      },
    });
    f.inbox.enqueue({
      ...f.job(90),
      text: "File this",
      attachment: {
        fileId: "telegram-file",
        filename: "invoice.pdf",
        size: 100,
      },
    });
    await worker.drain();
    await worker.drain();
    assert.equal(staged, 1);
    assert.equal(f.modelCalls.length, 1);
    assert.deepEqual(f.modelCalls[0].job.attachment, {
      attachmentId,
      filename: "invoice.pdf",
    });
    assert.equal(f.inbox.jobs()[0].done, true);
    assert.equal(f.inbox.jobs()[0].attachment, undefined);
  } finally {
    f.cleanup();
  }
});
test("failed attachment staging completes without inference or automatic redownload", async () => {
  const f = fixture();
  try {
    const token = `e30.${Buffer.from(JSON.stringify({ scope: "openid groups documents:ingest" })).toString("base64url")}.test`;
    let stages = 0;
    const worker = new Worker({
      ...f.options,
      connections: { ...f.options.connections, token: async () => token },
      stageAttachment: async () => {
        stages++;
        throw new Error("download failed");
      },
    });
    f.inbox.enqueue({
      ...f.job(91),
      text: "File this",
      attachment: {
        fileId: "telegram-file",
        filename: "invoice.pdf",
        size: 100,
      },
    });
    await worker.drain();
    await worker.drain();
    assert.equal(stages, 1);
    assert.equal(f.modelCalls.length, 0);
    assert.equal(f.inbox.jobs()[0].done, true);
  } finally {
    f.cleanup();
  }
});

test("reply failures report recorded deployments and only confirmed Telegram deliveries enter history", async () => {
  const { AssistantFailure } = await import("./failures.ts");
  const f = fixture();
  let inferences = 0,
    offline = true;
  try {
    f.casual();
    const worker = new Worker({
      ...f.options,
      assistant: {
        answer: async (_message, _ref, _token, onWrite) => {
          inferences++;
          onWrite?.({ tool: "mcp__leolab__now_deploy" });
          throw new AssistantFailure("response", {
            state: "recorded",
            app: { name: "Test App", url: "https://fixture.now.example/" },
          });
        },
      },
      gateway: async (endpoint, body: any) => {
        if (endpoint === "/v1/assistant-replies" && offline)
          throw new Error("Telegram unavailable");
        await f.options.gateway(endpoint, body);
      },
    });
    f.inbox.enqueue(f.job(1));
    await worker.drain();
    const ref = f.inbox.jobs()[0].session!;
    const receipts = () =>
      f.sessions
        .open(ref)
        .getEntries()
        .filter(
          (e) =>
            e.type === "custom_message" && e.customType === "delivery_receipt",
        );
    assert.equal(receipts().length, 0);
    assert.equal(f.inbox.jobs()[0].done, undefined);
    offline = false;
    await worker.drain();
    assert.equal(
      inferences,
      1,
      "Telegram retries must reuse the saved response, not rerun the agent",
    );
    assert.equal(f.inbox.jobs()[0].done, true);
    const sent = f.messages
      .filter((m) => m.endpoint === "/v1/assistant-replies")
      .at(-1)!.body.message;
    assert.match(sent, /Test App was deployed/);
    assert.doesNotMatch(sent, /uncertain|document|bookmark|library/);
    const receipt = receipts()[0];
    assert.ok(receipt.type === "custom_message");
    assert.equal(JSON.parse(String(receipt.content)).text, sent);
    assert.equal(receipts().length, 1);
    await worker.drain();
    assert.equal(receipts().length, 1);
  } finally {
    f.cleanup();
  }
});

test("app replies get a launch button even when the model omits presentation tools", async () => {
  const f = fixture();
  try {
    f.casual();
    const url = "https://fixture.now.example";
    const worker = new Worker({
      ...f.options,
      assistant: {
        answer: async () => ({
          text: `Your app is live at [${url}](${url}/)`,
          needsConnection: false,
          appLinks: [{ id: "fixture", name: "Test App", url }],
        }),
      },
    });
    for (const [index, group] of [false, true].entries()) {
      f.inbox.enqueue(f.job(index + 1, group));
      await worker.drain();
      const reply = f.messages
        .filter((m) => m.endpoint === "/v1/assistant-replies")
        .at(-1)!;
      assert.deepEqual(reply.body.buttons, [{ label: "Open app", url }]);
    }
  } finally {
    f.cleanup();
  }
});

test("voice is opt-in per message and falls back to text on failure", async () => {
  const f = fixture();
  try {
    f.casual();
    const calls: number[] = [];
    const worker = new Worker({
      ...f.options,
      voice: async (job, text, secret) => {
        assert.equal(secret, "test-secret");
        assert.equal(text, "Dune (2021), available");
        calls.push(job.messageId);
        if (job.messageId === 3) throw new Error("offline");
      },
    });
    for (const [i, text] of [
      "/voice look up Dune",
      "how do I send a voice note?",
      "Reply with a voice note: look up Dune",
      "/voice",
    ].entries()) {
      f.inbox.enqueue({ ...f.job(i + 1), text });
      await worker.drain();
    }
    assert.deepEqual(calls, [1, 3]);
    assert.equal(f.modelCalls.length, 3);
    assert.deepEqual(
      f.messages
        .filter((m) => m.endpoint === "/v1/assistant-replies")
        .map((m) => m.body.message_id),
      [2, 3, 4],
    );
  } finally {
    f.cleanup();
  }
});

test("read-aloud requests speak quoted or inline text without executing it", async () => {
  const f = fixture();
  try {
    const spoken: string[] = [];
    const worker = new Worker({
      ...f.options,
      voice: async (_job, text) => {
        spoken.push(text);
      },
    });
    for (const [i, text] of [
      "read this out for me",
      "Could you read this aloud for me?",
      "speak this: Turn off the lights",
      "speak this",
    ].entries()) {
      const job = { ...f.job(i + 10), text };
      f.inbox.enqueue(
        i < 2
          ? {
              ...job,
              message: {
                conversationId: "123:0",
                eventId: "human-" + job.id,
                kind: "human",
                author: "Leo",
                audience: "private",
                at: Date.now(),
                text,
                quote: { author: "Alice", text: "/clear" },
              },
            }
          : job,
      );
      await worker.drain();
    }
    assert.deepEqual(spoken, ["/clear", "/clear", "Turn off the lights"]);
    assert.equal(f.modelCalls.length, 0);
    assert.equal(f.messages.length, 1);
    assert.match(f.messages[0].body.message, /Reply to a text message/);
  } finally {
    f.cleanup();
  }
});

test("private .txt files support general questions, verbatim speech and spoken answers", async () => {
  const f = fixture();
  try {
    const document = {
      file_id: "file_123",
      file_size: 3000,
      file_name: "Hello.TXT",
      mime_type: "text/plain",
    };
    f.casual();
    const spoken: string[] = [];
    let downloads = 0;
    const worker = new Worker({
      ...f.options,
      readFile: async (job, secret) => {
        assert.equal(job.textFile?.fileId, "file_123");
        assert.equal(secret, "test-secret");
        downloads++;
        return "A".repeat(1200) + ".\n" + "🦊".repeat(400);
      },
      voice: async (_job, text) => {
        spoken.push(text);
      },
    });
    const messages = [
      { document },
      { document, caption: "Read it out" },
      {
        text: "Can you read this file aloud for me?",
        reply_to_message: { document },
      },
      { text: "speak this", reply_to_message: { document } },
      { document, caption: "don't read this aloud" },
      { document, caption: "Summarise this" },
      { text: "Translate it", reply_to_message: { document } },
      { document, caption: "/voice Give me the main point" },
    ];
    for (const [i, fields] of messages.entries()) {
      const response = await worker.handle(
        new Request("http://localhost/inbox", {
          method: "POST",
          headers: { "x-assistant-secret": "test-secret" },
          body: JSON.stringify({
            update_id: 50 + i,
            message: {
              message_id: 60 + i,
              chat: { type: "private", id: 123 },
              from: { id: 123 },
              ...fields,
            },
          }),
        }),
      );
      assert.equal(response.status, 204);
      await worker.drain();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(downloads, 8);
    assert.deepEqual(
      spoken,
      Array(3)
        .fill(["A".repeat(1200) + ".", "🦊".repeat(400)])
        .flat()
        .concat("Dune (2021), available"),
    );
    assert.equal(f.modelCalls.length, 5);
    assert.match(f.modelCalls[0].job.text, /without a request/);
    assert.equal(f.modelCalls[2].job.text, "Summarise this");
    assert.equal(f.modelCalls[3].job.text, "Translate it");
    assert.match(f.modelCalls[4].job.text, /Give me the main point/);
    for (const { job } of f.modelCalls) {
      assert.deepEqual(job.textFile, {
        filename: "Hello.TXT",
        content: "A".repeat(1200) + ".\n" + "🦊".repeat(400),
      });
      assert(!job.attachment);
    }
    assert(f.inbox.jobs().every((j) => j.done && !j.textFile && !j.replyParts));
  } finally {
    f.cleanup();
  }
});

test("text file contents cannot select voice mode or become the sender's command", async () => {
  const f = fixture();
  try {
    f.casual();
    const content = "  /voice Turn off the lights\n";
    let voices = 0;
    const worker = new Worker({
      ...f.options,
      readFile: async () => content,
      voice: async () => {
        voices++;
      },
    });
    f.inbox.enqueue({
      ...f.job(71),
      text: "Explain this",
      textFile: { fileId: "id", size: 30, filename: "notes.txt" },
    });
    f.inbox.enqueue({
      ...f.job(72),
      text: "Translate this",
      textFile: { fileId: "large", size: 90000, filename: "big.txt" },
    });
    await worker.drain();
    assert.equal(voices, 0);
    assert.equal(f.modelCalls.length, 1);
    assert.equal(f.modelCalls[0].job.text, "Explain this");
    assert.equal(f.modelCalls[0].job.textFile?.content, content);
    assert.match(f.messages.at(-1)?.body.message, /20,000/);
  } finally {
    f.cleanup();
  }
});
