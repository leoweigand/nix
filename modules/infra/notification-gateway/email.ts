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

export function emailHtml({ subject, message, format }: Email) {
  const body =
    format === "markdown"
      ? markdown(message, "email")
      : `<div style="white-space:pre-wrap">${escapeHtml(message)}</div>`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<style>
@media (prefers-color-scheme: dark) {
  body { background:#101a20 !important; color:#e4edee !important }
  .card { background:#19272e !important; border-color:#35474f !important }
  .brand, a { color:#72daca !important }
  .footer { color:#adc0c6 !important }
}
</style></head>
<body style="margin:0;padding:32px 12px;background:#eff4f5;color:#182f39;font:16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<div class="card" style="max-width:520px;margin:auto;background:#fff;border:1px solid #dce5e7;border-radius:14px;padding:28px;overflow-wrap:anywhere">
<div class="brand" style="color:#08776c;font-size:15px;font-weight:700;letter-spacing:.5px">&#9679;&nbsp; LeoLab</div>
<h1 style="font-size:24px;line-height:1.3;margin:14px 0 22px">${escapeHtml(subject)}</h1>
${body}
<div class="footer" style="border-top:1px solid #87999c55;margin-top:26px;padding-top:16px;color:#536972;font-size:13px">LeoLab &nbsp;·&nbsp; Homelab notifications</div>
</div></body></html>`;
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
    `From: ${from}`,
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
