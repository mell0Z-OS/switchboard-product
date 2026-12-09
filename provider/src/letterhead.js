// Dresses a plain-text email for the inbox: the same text, plus an HTML part
// with the animated Switchboard mark in a dark header band. Mail clients take
// only inline styles and tables, so this HTML is not held to the console's CSP.
//
// The logo travels inside the message (cid:) because Outlook and Gmail block
// remote images from a sender they do not know yet.

import { readFileSync } from "node:fs";

const LOGO = readFileSync(new URL("../public/brand/mail-logo.gif", import.meta.url));
const LOGO_CID = "logo@switchboard";
const CABLES = ["#12a5a5", "#d3227a", "#bad411", "#b42dbe", "#2badee", "#8550e2"];
const FONT = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
// The sign-off under every letter. site is the web address shown between the
// two lines; it is left out while empty.
export const SIGNATURE = {
  thanks: "Thanks for your interest in the Switchboard,",
  site: "https://switchboard.melltron.build",
  name: "— yours truly, Mail-Bot",
};
const signatureLines = () => [SIGNATURE.thanks, SIGNATURE.site, SIGNATURE.name].filter(Boolean);

const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const linkify = (s) => s.replace(/https:\/\/[^\s<]+[^\s<.,;:!?)]/g, (url) => `<a href="${url}" style="color:#0f6e6a">${url}</a>`);

const list = (lines) => `<ul style="margin:0 0 16px;padding-left:20px">${lines.map((l) => `<li style="margin:0 0 6px">${linkify(escape(l.slice(2)))}</li>`).join("")}</ul>`;

// Blank lines split paragraphs; a run of "- " lines (after an optional lead-in
// line) becomes a list.
function blocks(text) {
  return text
    .split(/\n\s*\n/)
    .map((block) => block.split("\n"))
    .map((lines) => {
      if (lines.every((l) => l.startsWith("- "))) return list(lines);
      if (lines.length > 1 && lines.slice(1).every((l) => l.startsWith("- "))) {
        return `<p style="margin:0 0 8px">${linkify(escape(lines[0]))}</p>${list(lines.slice(1))}`;
      }
      return `<p style="margin:0 0 16px">${lines.map((l) => linkify(escape(l))).join("<br>")}</p>`;
    })
    .join("\n");
}

export function letterhead({ subject, text }) {
  const preview = escape((text.split("\n").find((l) => l.trim() && !/^(hello|hi)\b/i.test(l.trim())) || "").slice(0, 140));
  const strip = CABLES.map((c) => `<td height="4" style="height:4px;line-height:4px;font-size:0;background:${c}">&nbsp;</td>`).join("");
  const html = `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escape(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#eef0f1">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${preview}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef0f1">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;background:#ffffff;border-radius:10px;overflow:hidden">
<tr><td style="background:#15191c;padding:16px 24px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="48" style="width:48px"><img src="cid:${LOGO_CID}" width="48" height="48" alt="Switchboard" style="display:block;border:0;border-radius:10px"></td>
<td style="padding-left:14px;font-family:${FONT};color:#e7eaec;font-size:20px;font-weight:700;letter-spacing:.2px">Switchboard</td>
</tr></table>
</td></tr>
<tr><td style="padding:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${strip}</tr></table></td></tr>
<tr><td style="padding:28px 24px 12px;font-family:${FONT};font-size:15px;line-height:1.55;color:#1d2327">
${blocks(text)}
</td></tr>
<tr><td style="padding:16px 24px 22px;border-top:1px solid #e3e6e8;font-family:${FONT};font-size:13px;line-height:1.6;color:#4a5358">
${signatureLines().map((l) => `<div>${linkify(escape(l))}</div>`).join("\n")}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  return {
    text: `${text}\n\n-- \n${signatureLines().join("\n")}`,
    html,
    attachments: [{ filename: "switchboard.gif", content: LOGO, contentType: "image/gif", cid: LOGO_CID, contentDisposition: "inline" }],
    headers: { "Content-Language": "en" },
  };
}
