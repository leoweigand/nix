import { marked, type Token, type Tokens } from "marked";

export type MessageFormat = "text" | "markdown";

export function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Only emit our own tags. HTML in the source is displayed literally.
export function markdown(source: string, channel: "email" | "telegram") {
  const mail = channel === "email";
  const newline = mail ? "<br>" : "\n";
  const gap = mail ? "" : "\n\n";
  function render(tokens: Token[], depth = 0, quoted = false): string {
    if (depth > 24) throw new RangeError("Markdown nesting too deep");
    return tokens
      .map((token): string => {
        const inner = () =>
          render(("tokens" in token && token.tokens) || [], depth + 1, quoted);
        switch (token.type) {
          case "def":
          case "space":
            return "";
          case "br":
            return newline;
          case "paragraph":
            return mail
              ? `<p style="margin:0 0 16px">${inner()}</p>`
              : inner() + gap;
          case "heading": {
            const tag = token.depth === 1 ? "h2" : "h3";
            return mail
              ? `<${tag} style="margin:22px 0 8px;font-size:18px">${inner()}</${tag}>`
              : `<b>${inner()}</b>${gap}`;
          }
          case "strong":
            return `<b>${inner()}</b>`;
          case "em":
            return `<i>${inner()}</i>`;
          case "code":
            return `<pre${mail ? ' style="white-space:pre-wrap;padding:12px;border:1px solid #87999c;border-radius:6px"' : ""}>${escapeHtml(token.text)}</pre>${gap}`;
          case "codespan":
            return `<code>${escapeHtml(token.text)}</code>`;
          case "blockquote": {
            const body = render(token.tokens ?? [], depth + 1, true).trim();
            if (!mail && quoted) return body + gap;
            return `<blockquote${mail ? ' style="margin:16px 0;padding-left:14px;border-left:3px solid #219989"' : ""}>${body}</blockquote>${gap}`;
          }
          case "list": {
            const start = Number(token.start);
            const items = token.items.map(
              (item: Tokens.ListItem, i: number) => {
                const body = render(item.tokens, depth + 1, quoted).trim();
                return mail
                  ? `<li>${body}</li>`
                  : (token.ordered ? `${start + i}. ` : "• ") + body;
              },
            );
            if (!mail) return items.join("\n") + gap;
            return token.ordered
              ? `<ol start="${start}">${items.join("")}</ol>`
              : `<ul>${items.join("")}</ul>`;
          }
          case "link": {
            const url = URL.parse(token.href);
            if (!url || !["http:", "https:"].includes(url.protocol))
              return inner();
            return `<a href="${escapeHtml(url.href)}"${mail ? ' style="color:#08776c;text-decoration:underline"' : ""}>${inner()}</a>`;
          }
          case "image":
            return escapeHtml(token.text);
          case "text":
            if (token.tokens) return inner();
            return escapeHtml(token.text).replaceAll("\n", newline);
          case "escape":
            return escapeHtml(token.text);
          default:
            return escapeHtml(token.raw).replaceAll("\n", newline);
        }
      })
      .join("");
  }
  return (
    render(marked.lexer(source, { gfm: false })).trim() || escapeHtml(source)
  );
}

export function telegramText(message: string, format: MessageFormat) {
  return format === "markdown"
    ? { text: markdown(message, "telegram"), parse_mode: "HTML" }
    : { text: message };
}
