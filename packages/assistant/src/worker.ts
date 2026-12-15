import type { ConversationMessage } from "./conversation.ts";
import { fileCharacterLimit, readTextFile } from "./attachments.ts";
import { voiceParts, readAloud, sendVoice, voicePrompt } from "./voice.ts";
import { cardMarkdown, type ReplyButton } from "./replies.ts";
import type { Connections } from "./connections.ts";
import { callbackPath, ConnectionRequired } from "./connections.ts";
import {
  authorized,
  eligibleJob,
  notificationJob,
  type Inbox,
  type Job,
  type Policy,
} from "./inbox.ts";
import { wantsFileSpeech, messageForJob } from "./telegram.ts";
import { Sessions, isCompaction } from "./sessions.ts";
import type { EveAssistant } from "./eve.ts";
import { decodeJwt } from "jose";
import { randomBytes } from "node:crypto";
import { AssistantFailure, failureReply } from "./failures.ts";
import { withNowLaunchButtons } from "./now-links.ts";

type Gateway = (endpoint: string, body: unknown) => Promise<void>;
interface Options {
  secret: string;
  sessions: Sessions;
  policy: Policy;
  inbox: Inbox;
  connections: Pick<Connections, "begin" | "complete" | "token">;
  assistant: Pick<EveAssistant, "answer"> &
    Partial<Pick<EveAssistant, "writeAttempt" | "operationState">>;
  gateway: Gateway;
  voice?: typeof sendVoice;
  readFile?: typeof readTextFile;
  log?: Pick<Console, "info" | "error">;
  stageAttachment?: (job: Job, token: string) => Promise<string>;
}
export class Worker {
  options: Options;
  working = false;
  stopping = false;
  log: Pick<Console, "info" | "error">;
  constructor(options: Options) {
    this.options = options;
    this.log = options.log ?? console;
  }
  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz" && request.method === "GET")
      return new Response(null, { status: 204 });
    if (url.pathname === callbackPath && request.method === "GET") {
      const headers = {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      };
      try {
        await this.options.connections.complete(url);
        // Waiting jobs themselves are the durable resumption signal, including after a crash here.
        void this.drain();
        return new Response(
          "Connected to LeoLab. You can close this page and return to Telegram; your pending request will continue automatically.",
          { headers },
        );
      } catch (error) {
        this.log.error(JSON.stringify({ event: "assistant_oauth_failed" }));
        return new Response(
          error instanceof ConnectionRequired
            ? error.message
            : "Sign-in could not be completed. Send /connect to the bot to try again.",
          { status: 400, headers },
        );
      }
    }
    if (url.pathname !== "/inbox" || request.method !== "POST")
      return new Response(null, { status: 404 });
    if (
      !authorized(
        request.headers.get("x-assistant-secret"),
        this.options.secret,
      )
    )
      return new Response(null, { status: 401 });
    try {
      if (Number(request.headers.get("content-length")) > 1024 * 1024)
        return new Response(null, { status: 413 });
      const reader = request.body?.getReader();
      let body = "";
      const decoder = new TextDecoder();
      let bytes = 0;
      if (reader) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > 1024 * 1024) {
              await reader.cancel();
              return new Response(null, { status: 413 });
            }
            body += decoder.decode(value, { stream: true });
          }
          body += decoder.decode();
        } finally {
          reader.releaseLock();
        }
      }
      const payload = JSON.parse(body);
      if (payload && typeof payload === "object" && payload.callback_query) {
        const callback = payload.callback_query;
        if (
          typeof callback !== "object" ||
          !callback ||
          typeof callback.data !== "string" ||
          !callback.from ||
          String(callback.from.id) !== this.options.policy.ownerId ||
          !callback.message?.chat ||
          !Number.isSafeInteger(callback.message.message_id)
        )
          return new Response(null, { status: 204 });
        const chatId = String(callback.message.chat.id);
        const original = this.options.inbox
          .jobs()
          .find(
            (candidate) =>
              candidate.chatId === chatId &&
              candidate.senderId === this.options.policy.ownerId &&
              candidate.topicId === callback.message.message_thread_id &&
              candidate.buttons?.some(
                (button) => button.token === callback.data,
              ),
          );
        const button = original?.buttons?.find(
          (item) => item.token === callback.data,
        );
        if (!original || !button) return new Response(null, { status: 204 });
        if ((original.buttonsExpireAt ?? 0) <= Date.now()) {
          await this.reply(
            original,
            "Those buttons have expired. Ask me again for fresh choices.",
          );
          return new Response(null, { status: 204 });
        }
        const result = this.options.inbox.enqueue({
          id: `choice-${original.id}${button.choiceGroup ? `-${button.choiceGroup}` : ""}`,
          chatId,
          senderId: original.senderId,
          destination: original.destination,
          text: button.label,
          messageId: callback.message.message_id,
          ...(original.topicId === undefined
            ? {}
            : { topicId: original.topicId }),
          receivedAt: Date.now(),
        });
        if (result === "full") return new Response(null, { status: 503 });
        if (result === "duplicate") {
          await this.reply(original, "This choice has already been selected.");
          return new Response(null, { status: 204 });
        }
        setImmediate(() => void this.drain());
        return new Response(null, { status: 204 });
      }
      const job =
        notificationJob(payload, this.options.policy) ??
        eligibleJob(payload, this.options.policy);
      if (!job) return new Response(null, { status: 204 });
      const result = this.options.inbox.enqueue(job);
      setImmediate(() => void this.drain());
      return new Response(null, { status: result === "full" ? 503 : 204 });
    } catch {
      return new Response(null, { status: 400 });
    }
  }
  private prepare(job: Job, reset = false): void {
    if (!job.session) {
      const message = messageForJob(job);
      job.session = this.options.sessions.select(
        message.conversationId,
        message.at,
        reset,
      );
      this.options.inbox.save(job);
    }
  }
  private command(job: Job): string | undefined {
    const first =
      job.text
        .trim()
        .split(/\s+/)
        .filter(
          (part) =>
            part.toLowerCase() !==
            `@${this.options.policy.botUsername?.toLowerCase()}`,
        )[0] ?? "";
    if (first.startsWith("/")) return first.split("@")[0].toLowerCase();
    return undefined;
  }
  private async connect(job: Job): Promise<void> {
    job.waitingForAuth = true;
    this.options.inbox.save(job);
    if (job.authNoticeSent) return;
    const url = await this.options.connections.begin(job.senderId);
    const message = `Connect your Pocket ID account so I can use documents, bookmarks, media and Home Assistant tools for you:\n${url}\n\nThis link expires in 10 minutes. After you approve, I'll continue your pending request. Send /connect for a new link if it expires.`;
    // The allowlisted owner's private destination is never selected from model output.
    if (job.chatId === job.senderId) {
      await this.options.gateway("/v1/assistant-replies", {
        secret: this.options.secret,
        to: "leo",
        message,
      });
    } else {
      try {
        await this.options.gateway("/v1/assistant-replies", {
          secret: this.options.secret,
          to: job.destination,
          message,
          ephemeral_receiver: job.senderId,
          message_id: job.messageId,
          ...(job.topicId === undefined
            ? {}
            : { message_thread_id: job.topicId }),
        });
      } catch {
        await this.options.gateway("/v1/assistant-replies", {
          secret: this.options.secret,
          to: "leo",
          message,
        });
        await this.reply(
          job,
          "I've sent you a private sign-in link in our DM. I'll continue here after you connect.",
        );
      }
    }
    job.authNoticeSent = true;
    this.options.inbox.save(job);
  }
  private async reply(
    job: Job,
    message: string,
    rich = false,
    buttons?: ReplyButton[],
  ): Promise<void> {
    await this.options.gateway("/v1/assistant-replies", {
      to: job.destination,
      message,
      ...(rich ? { rich: true } : {}),
      ...(rich && (buttons ?? job.buttons)?.length
        ? { buttons: buttons ?? job.buttons }
        : {}),
      message_id: job.messageId,
      ...(job.topicId === undefined ? {} : { message_thread_id: job.topicId }),
      secret: this.options.secret,
    });
  }
  private async deliver(job: Job): Promise<void> {
    if (job.reply === "" && job.reactionSent && !job.replyParts?.length) {
      this.finish(job);
      return;
    }
    if (!job.replyPrepared) {
      const notices: string[] = [];
      if (job.session && !job.control) {
        const manager = this.options.sessions.open(job.session);
        const entries = manager.getEntries();
        if (
          !job.noticeSent &&
          !this.options.inbox
            .jobs()
            .some(
              (previous) =>
                previous.noticeSent &&
                previous.session?.file === job.session!.file,
            ) &&
          !entries.some(
            (e) =>
              e.type === "custom" &&
              e.customType === "session-notice-delivered",
          )
        ) {
          notices.push(
            this.options.sessions.metadata(manager).reason ===
              "twenty-message limit"
              ? "Context cleared (message limit reached)"
              : "🐾",
          );
        }
        const count = entries.filter(isCompaction).length;
        const previous = [...entries]
          .reverse()
          .find(
            (e) => e.type === "custom" && e.customType === "compaction-notice",
          );
        const noticed =
          previous?.type === "custom"
            ? Number((previous.data as { count: number }).count)
            : 0;
        if (count > noticed)
          notices.push(
            "Earlier conversation in this session has been summarized.",
          );
      }
      job.replyParts ??= [{ text: job.reply!, buttons: job.buttons }];
      if (notices.length)
        job.replyParts[0].text = `${notices.join("\n")}\n\n${job.replyParts[0].text}`;
      job.replyPrepared = true;
      this.options.inbox.save(job);
    }
    for (let i = job.deliveredParts ?? 0; i < job.replyParts!.length; i++) {
      const part = job.replyParts![i];
      let spoken = false;
      if (
        job.readAloud ||
        (job.generated &&
          voicePrompt(job, this.options.policy.botUsername) &&
          job.replyParts!.length === 1 &&
          !part.buttons?.length &&
          part.text.length <= 2000 &&
          !/https?:\/\/|```/.test(part.text))
      ) {
        try {
          await (this.options.voice ?? sendVoice)(
            job,
            job.readAloud
              ? part.text
              : part.text
                  .replace(/^🐾\s*/, "")
                  .replaceAll("**", "")
                  .replaceAll("`", ""),
            this.options.secret,
          );
          spoken = true;
        } catch {
          this.log.error(
            JSON.stringify({
              event: "assistant_voice_failed",
              updateId: job.id,
            }),
          );
        }
      }
      if (!spoken)
        await this.reply(
          job,
          job.readAloud
            ? "I couldn’t send the voice note. Please try again."
            : part.text,
          job.generated === true,
          part.buttons ?? [],
        );
      job.deliveredParts = i + 1;
      this.options.inbox.save(job);
      this.recordReply(job, i);
    }
    if (job.session && !job.control) {
      const manager = this.options.sessions.open(job.session);
      manager.appendCustomEntry("session-notice-delivered", {});
      manager.appendCustomEntry("compaction-notice", {
        count: manager.getEntries().filter(isCompaction).length,
      });
    }
    this.finish(job);
  }
  private recordReply(job: Job, index: number): void {
    if (job.session && job.kind !== "notification" && !job.control && job.reply)
      this.options.sessions.delivered(
        job.session,
        index === 0 ? `reply-${job.id}` : `reply-${job.id}-${index}`,
        job.replyParts?.[index].text ?? job.reply,
        job.generated ?? false,
      );
  }
  private finish(job: Job): void {
    // Also reconcile a crash after saving delivery progress but before recording the session event.
    for (let i = 0; i < (job.replyParts?.length ?? 1); i++)
      this.recordReply(job, i);
    job.done = true;
    job.text = "";
    delete job.message;
    delete job.textFile;
    delete job.attachment;
    delete job.attachmentId;
    delete job.reply;
    delete job.replyParts;
    delete job.waitingForAuth;
    delete job.authNoticeSent;
    delete job.writeAttempted;
    delete job.writeOperation;
    this.options.inbox.save(job);
    this.log.info(
      JSON.stringify({ event: "assistant_delivered", updateId: job.id }),
    );
  }
  private async loadTextFile(
    job: Job,
  ): Promise<{ content: string } | { error: string }> {
    const error =
      "Please split the file into sections of up to 20,000 characters.";
    if (job.textFile!.size > fileCharacterLimit * 4) return { error };
    try {
      const content = await (this.options.readFile ?? readTextFile)(
        job,
        this.options.secret,
      );
      return Array.from(content).length > fileCharacterLimit
        ? { error }
        : { content };
    } catch {
      return {
        error:
          "I couldn’t read the file. Please resend a non-empty UTF-8 .txt file.",
      };
    }
  }
  private async speakFile(job: Job, text: string) {
    const parts = voiceParts(text);
    for (let i = job.deliveredParts ?? 0; i < parts.length; i++) {
      if (this.stopping) return;
      try {
        await (this.options.voice ?? sendVoice)(
          job,
          parts[i],
          this.options.secret,
        );
      } catch {
        this.log.error(
          JSON.stringify({
            event: "assistant_voice_failed",
            updateId: job.id,
            part: i + 1,
          }),
        );
        return `I couldn’t send voice note ${i + 1} of ${parts.length}. Please try again.`;
      }
      job.deliveredParts = i + 1;
      this.options.inbox.save(job);
    }
    this.finish(job);
  }
  private async process(job: Job): Promise<void> {
    if (job.reply !== undefined) {
      await this.deliver(job);
      return;
    }
    const interruptedWrite = this.options.assistant.writeAttempt?.(
      messageForJob(job),
    );
    if (interruptedWrite && !job.writeAttempted) {
      job.writeAttempted = true;
      job.writeOperation = interruptedWrite;
      this.options.inbox.save(job);
    }
    const command = this.command(job);
    const prompt = voicePrompt(job, this.options.policy.botUsername);
    if (job.kind === "notification") {
      this.prepare(job);
      this.options.sessions.record(job.session!, messageForJob(job));
      this.finish(job);
      return;
    }
    const speakFile = job.textFile && wantsFileSpeech(job.text);
    const passage = job.textFile
      ? undefined
      : readAloud(job, this.options.policy.botUsername);
    if (passage !== undefined) {
      job.control = true;
      if (!passage)
        job.reply =
          "Reply to a text message or put the text after “speak this:”.";
      else if (passage.length > 2000)
        job.reply = "Please send up to 2,000 characters at a time.";
      else {
        job.readAloud = true;
        job.reply = passage;
      }
    } else if (prompt === "" && !speakFile) {
      job.control = true;
      job.reply = "Use /voice followed by your question.";
    } else if (command === "/session") {
      job.control = true;
      job.reply = this.options.sessions.status(
        messageForJob(job).conversationId,
      );
    } else if (command === "/clear") {
      job.control = true;
      this.prepare(job, true);
      job.reply = "Context cleared";
      job.noticeSent = true;
      this.options.sessions
        .open(job.session!)
        .appendCustomEntry("session-notice-delivered", {});
    } else if (command === "/connect") {
      job.control = true;
      // Explicit /connect also resends a still-valid link to recover a missed DM.
      job.authNoticeSent = false;
      await this.connect(job);
      this.finish(job);
      return;
    }
    if (command === "/start" || command === "/help") {
      job.control = true;
      job.reply =
        "Hi! Send a .txt file in our private chat and ask me about it. Ask me to find a document, file a PDF/photo in our private chat, save or find your bookmarks, inspect or control your lights and blinds, look up a film or request a movie or TV season. I'll send you a private Pocket ID link when I need MCP access. Use /voice followed by your question for a voice note. /connect connects or renews your account; /clear starts a new conversation; /session shows the current session. Sessions restart after twenty conversation messages or ten minutes of inactivity.";
    } else if (job.control) {
      // Deterministic commands do not invoke the model or consume the conversation budget.
    } else if (job.writeAttempted) {
      // A restart after a write cannot prove its result. Never replay device commands or acquisition automatically.
      job.reply = failureReply(
        this.options.assistant.operationState?.(messageForJob(job)) ?? {
          state: "uncertain",
        },
        true,
        job.writeOperation,
      );
    } else {
      const token = speakFile
        ? undefined
        : await this.options.connections.token(job.senderId);
      if (job.waitingForAuth && !token) {
        await this.connect(job);
        return;
      }
      let textFile: ConversationMessage["textFile"];
      if (job.textFile) {
        const file = await this.loadTextFile(job);
        if ("error" in file || speakFile) {
          const error =
            "error" in file
              ? file.error
              : await this.speakFile(job, file.content);
          if (error) {
            job.control = true;
            job.reply = error;
            delete job.deliveredParts;
            this.options.inbox.save(job);
            await this.deliver(job);
          }
          return;
        }
        textFile = {
          filename: job.textFile.filename ?? "attachment.txt",
          content: file.content,
        };
      }
      this.prepare(job);
      if (job.waitingForAuth) {
        delete job.waitingForAuth;
        this.options.inbox.save(job);
      }
      if (job.attachment && !job.attachmentId) {
        if (
          !token ||
          !["documents:ingest", "groups"].every((scope) => {
            // Connections verified the token; only consent selection happens here.
            const payload = decodeJwt(token);
            return (
              typeof payload.scope === "string" &&
              payload.scope.split(" ").includes(scope)
            );
          })
        ) {
          await this.connect(job);
          return;
        }
        if (!this.options.stageAttachment)
          throw new Error("Attachment transfer unavailable");
        try {
          job.attachmentId = await this.options.stageAttachment(job, token);
          this.options.inbox.save(job);
        } catch {
          job.reply =
            "I couldn't prepare that attachment for Paperless, so nothing was submitted for filing. Send /connect if document permissions need renewing, then resend a PDF, JPEG, PNG or WebP up to 20 MiB in our private chat.";
          this.options.inbox.save(job);
          await this.deliver(job);
          return;
        }
      }
      const input = messageForJob(job);
      if (textFile) input.textFile = textFile;
      this.options.sessions.record(job.session!, input);
      const typing = () =>
        this.options
          .gateway("/v1/typing", { to: job.destination })
          .catch(() => {});
      await typing();
      const timer = setInterval(() => void typing(), 4500);
      let needsConnection = false;
      try {
        if (prompt)
          input.text =
            "Write a short spoken answer in plain text for a voice note. The host handles speech. Answer this request: " +
            prompt;
        const result = await this.options.assistant.answer(
          input,
          job.session!,
          token,
          (attempt) => {
            job.writeOperation = attempt;
            job.writeAttempted = true;
            this.options.inbox.save(job);
          },
          async (emoji) => {
            if (job.reactionEmoji === emoji) return;
            await this.options.gateway("/v1/reactions", {
              to: job.destination,
              message_id: job.messageId,
              emoji,
            });
            job.reactionSent = true;
            job.reactionEmoji = emoji;
            this.options.inbox.save(job);
          },
        );
        needsConnection = result.needsConnection;
        if (!needsConnection) {
          job.reply = result.text;
          job.generated = true;
          const buttons = withNowLaunchButtons(
            result.text,
            result.appLinks,
            result.buttons,
          );
          if (result.cards?.length) {
            job.replyParts = result.cards.map((card, index) => ({
              text: cardMarkdown(card),
              buttons: withNowLaunchButtons(
                card.text,
                result.appLinks,
                card.buttons,
              ).map((button) =>
                button.url
                  ? button
                  : {
                      ...button,
                      token: randomBytes(18).toString("base64url"),
                      choiceGroup: String(index),
                    },
              ),
            }));
            job.buttons = job.replyParts.flatMap((part) => part.buttons ?? []);
            job.buttonsExpireAt = Date.now() + 10 * 60 * 1000;
          } else if (buttons.length) {
            job.buttons = buttons.map((button) =>
              button.url
                ? button
                : { ...button, token: randomBytes(18).toString("base64url") },
            );
            job.buttonsExpireAt = Date.now() + 10 * 60 * 1000;
          }
        }
      } catch (error) {
        this.log.error(
          JSON.stringify({
            event: "assistant_failed",
            updateId: job.id,
            stage:
              error instanceof AssistantFailure ? error.kind : "generation",
            operations:
              error instanceof AssistantFailure
                ? error.operations.state
                : job.writeAttempted
                  ? "uncertain"
                  : "none",
          }),
        );
        job.reply = failureReply(
          error instanceof AssistantFailure
            ? error.operations
            : { state: job.writeAttempted ? "uncertain" : "none" },
          false,
          job.writeOperation,
        );
      } finally {
        clearInterval(timer);
      }
      if (needsConnection) {
        await this.connect(job);
        return;
      }
    }
    this.options.inbox.save(job);
    await this.deliver(job);
  }
  async drain(): Promise<void> {
    if (this.working || this.stopping) return;
    this.working = true;
    try {
      const blockedChats = new Map<string, string>();
      for (const job of this.options.inbox.jobs().filter((j) => !j.done)) {
        if (this.stopping) break;
        const message = messageForJob(job);
        const chat = message.conversationId;
        try {
          if (
            blockedChats.has(chat) &&
            job.kind !== "notification" &&
            !["/connect", "/help", "/start", "/clear", "/session"].includes(
              this.command(job) ?? "",
            )
          ) {
            const candidate =
              job.session ?? this.options.sessions.select(chat, message.at);
            if (candidate.file === blockedChats.get(chat)) continue;
            job.session = candidate;
            this.options.inbox.save(job);
          }
          await this.process(job);
          if (job.waitingForAuth && job.session)
            blockedChats.set(chat, job.session.file);
          if (this.command(job) === "/clear") blockedChats.delete(chat);
        } catch {
          this.log.error(
            JSON.stringify({
              event: "assistant_delivery_failed",
              updateId: job.id,
            }),
          );
          break;
        }
      }
    } finally {
      this.working = false;
    }
  }
}
