import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Job } from "./inbox.ts";

// Only the sender's current instruction can opt in, never a quote, tool result or button.
function senderText(job: Job, username?: string) {
  if (typeof job.id !== "number" || job.kind === "notification") return;
  let text = job.text.trim();
  const mention = "@" + username?.toLowerCase();
  if (username && text.split(/\s+/)[0].toLowerCase() === mention)
    text = text.slice(mention.length).trim();
  return text;
}

export function readAloud(job: Job, username?: string) {
  const text = senderText(job, username);
  if (!text) return;
  const match =
    /^(?:(?:can|could|would) you )?(?:please )?(?:read this (?:out(?: loud)?|aloud)|speak this)(?: for me)?(?:,? please)?(?:[?:,.!—-]\s*|\s+|$)/i.exec(
      text,
    );
  if (!match) return;
  return (
    text.slice(match[0].length).trim() || job.message?.quote?.text.trim() || ""
  );
}

export function voicePrompt(job: Job, username?: string) {
  const text = senderText(job, username);
  if (!text) return;
  const mention = "@" + username?.toLowerCase();
  const command = /^\/voice(@\w+)?(?:\s+|$)/i.exec(text);
  if (command && (!command[1] || command[1].toLowerCase() === mention))
    return text.slice(command[0].length).trim();
  const instruction =
    /(?:^|[.!?]\s+)(?:please\s+|(?:can|could|would) you (?:please )?)?(?:(?:reply|respond|answer)(?: to me)? (?:with|in|as|by|via) (?:a |an )?(?:voice(?: note| message| memo| audio)?|audio(?: message)?)|send (?:me )?a voice (?:note|message|memo)|(?:bitte )?antworte (?:mir )?(?:mit einer |als )sprachnachricht)(?=\s*[:,.!?]|$)/i;
  const match = instruction.exec(text);
  if (match)
    return (
      (
        text.slice(0, match.index) +
        " " +
        text.slice(match.index + match[0].length).replace(/^\s*[:,.!?]\s*/, "")
      ).trim() || "Repeat your last answer."
    );
}

export async function speech(text: string, fetcher: typeof fetch = fetch) {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir) throw new Error("Missing speech credential");
  const key = (await readFile(join(dir, "fish-api-key"), "utf8")).trim();
  if (!key) throw new Error("Empty speech credential");
  const response = await fetcher("https://api.fish.audio/v1/tts", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    headers: {
      authorization: "Bearer " + key,
      "content-type": "application/json",
      model: "s3-pro-free",
    },
    body: JSON.stringify({
      text,
      format: "mp3",
      reference_id: "933563129e564b19a115bedd57b7406a",
    }),
  });
  if (
    !response.ok ||
    !response.headers.get("content-type")?.startsWith("audio/mpeg") ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error("Speech unavailable");
  }
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 10 * 1024 * 1024) throw new Error("Speech too large");
    parts.push(new Uint8Array(chunk));
  }
  if (!size) throw new Error("Empty speech");
  return new File(parts, "reply.mp3", { type: "audio/mpeg" });
}

export async function sendVoice(
  job: Job,
  text: string,
  secret: string,
  fetcher: typeof fetch = fetch,
) {
  const form = new FormData();
  form.set("to", job.destination);
  form.set("voice", await speech(text, fetcher));
  const result = await fetcher("http://127.0.0.1:9087/v1/assistant-voice", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: {
      "x-assistant-secret": secret,
      "x-message-id": String(job.messageId),
      ...(job.topicId === undefined
        ? {}
        : { "x-topic-id": String(job.topicId) }),
    },
    body: form,
  });
  if (!result.ok) throw new Error("Voice delivery failed");
}

// Prefer sentence boundaries and never split a Unicode code point.
export function voiceParts(text: string) {
  const chars = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < chars.length;) {
    let end = Math.min(i + 1500, chars.length);
    if (end < chars.length) {
      let space = 0;
      for (let j = end; j > i + 750; j--) {
        if (!/\s/.test(chars[j])) continue;
        space ||= j;
        if (chars[j] === "\n" || /[.!?。！？]/.test(chars[j - 1])) {
          space = j;
          break;
        }
      }
      end = space || end;
    }
    const part = chars.slice(i, end).join("").trim();
    if (part) parts.push(part);
    i = end;
  }
  return parts;
}
