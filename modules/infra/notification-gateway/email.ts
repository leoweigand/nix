import { spawn } from "node:child_process";

export interface Email {
  to: string;
  subject: string;
  message: string;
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

export function formatEmail(
  { to, subject, message }: Email,
  from: string,
): string {
  const body = Buffer.from(message.replace(/\r\n?|\n/g, "\r\n")).toString(
    "base64",
  );
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeSubject(subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    ...(body.match(/.{1,76}/g) ?? []),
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
