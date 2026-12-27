import { readFileSync } from "node:fs";
import { escapeHtml, markdown, type MessageFormat } from "./format.ts";
import { spawn } from "node:child_process";

export interface Email {
  to: string;
  subject: string;
  message: string;
  format?: MessageFormat;
}

// Fold RFC 2047 words between Unicode characters, never inside a UTF-8 sequence.
function encodeSubject(subject: string): string {
  const words: string[] = [];
  let chunk = "";
  for (const char of subject) {
    if (Buffer.byteLength(chunk + char) > 42) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  words.push(chunk);
  return words
    .map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`)
    .join("\r\n ");
}

const template = readFileSync(
  new URL("./template.html", import.meta.url),
  "utf8",
);

export function emailHtml({ subject, message, format }: Email) {
  const body =
    format === "markdown"
      ? markdown(message, "email")
      : `<div style="white-space:pre-wrap">${escapeHtml(message)}</div>`;
  // Extract the preview from the rendered text so Markdown syntax stays out of the inbox.
  const preview = body
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const fields: Record<string, string> = {
    title: escapeHtml(subject),
    content: body,
    preheader: Array.from(preview)
      .slice(0, 120)
      .join("")
      .replace(/&[a-z]*$/, ""),
    footer: "Homelab notifications · Picard",
  };
  // Substitute once so literal placeholders and dollar signs survive in messages.
  return template.replace(
    /{{(title|content|preheader|footer)}}/g,
    (_, key) => fields[key],
  );
}

export function formatEmail(email: Email, from: string): string {
  // The delimiter contains characters outside the base64 alphabet.
  const boundary = "=_leolab_notification";
  function part(type: string, text: string) {
    const encoded = Buffer.from(text.replace(/\r\n?|\n/g, "\r\n")).toString(
      "base64",
    );
    return [
      `--${boundary}`,
      `Content-Type: text/${type}; charset=UTF-8`,
      "Content-Transfer-Encoding: base64",
      "",
      ...(encoded.match(/.{1,76}/g) ?? []),
    ];
  }
  return [
    `From: LeoLab <${from}>`,
    `To: ${email.to}`,
    `Subject: ${encodeSubject(email.subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    ...part("plain", email.message),
    ...part("html", emailHtml(email)),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

export async function sendEmail(email: Email): Promise<boolean> {
  const binary = process.env.NOTIFICATION_MSMTP;
  const from = process.env.NOTIFICATION_FROM;
  if (!binary || !from) return false;
  return new Promise((resolve) => {
    // Limit the child to this message. It needs no bot credentials or config files.
    const child = spawn(
      binary,
      [
        "--host=127.0.0.1",
        "--port=2525",
        "--tls=off",
        "--auth=off",
        "--timeout=15",
        `--from=${from}`,
        "--read-recipients",
      ],
      { env: {}, timeout: 20000 },
    );
    // Landlock blocks opening /dev/null. Drain pipes without logging message details.
    child.stdout.resume();
    child.stderr.resume();
    child.once("error", (error: NodeJS.ErrnoException) => {
      console.warn("Could not start msmtp", { code: error.code });
      resolve(false);
    });
    child.once("close", (code, signal) => {
      if (code !== 0) console.warn("msmtp failed", { code, signal });
      resolve(code === 0);
    });
    child.stdin.once("error", () => resolve(false));
    child.stdin.end(formatEmail(email, from));
  });
}
