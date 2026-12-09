import { test } from "node:test";
import assert from "node:assert/strict";
import { letterhead } from "../src/letterhead.js";
import { letterTransport } from "../src/mail.js";

test("a letter keeps its text and gains an English HTML part with the logo inline", () => {
  const text = "Hello Pat,\n\nYour hub is on the network.\n\nStill in the way:\n- Check the <cable> & port.\n- Open https://hubs.example/setup.";
  const out = letterhead({ subject: "Setup & you", text });
  assert.equal(out.text, `${text}\n\n-- \nThanks for your interest in the Switchboard,\nhttps://switchboard.melltron.build\n— yours truly, Mail-Bot`);
  assert.match(out.html, /<div>Thanks for your interest in the Switchboard,<\/div>\n<div><a href="https:\/\/switchboard\.melltron\.build"[^>]*>https:\/\/switchboard\.melltron\.build<\/a><\/div>\n<div>— yours truly, Mail-Bot<\/div>/);
  assert.equal(out.headers["Content-Language"], "en");
  assert.match(out.html, /<html lang="en"/);
  assert.match(out.html, /<title>Setup &amp; you<\/title>/);
  assert.match(out.html, /Check the &lt;cable&gt; &amp; port\./);
  assert.match(out.html, /<li[^>]*>Open <a href="https:\/\/hubs\.example\/setup"[^>]*>https:\/\/hubs\.example\/setup<\/a>\.<\/li>/);
  assert.match(out.html, /<p[^>]*>Still in the way:<\/p><ul/);
  assert.equal(out.html.includes("<cable>"), false);
  const [logo] = out.attachments;
  assert.match(out.html, new RegExp(`src="cid:${logo.cid}"`));
  assert.equal(logo.contentType, "image/gif");
  assert.equal(logo.content.subarray(0, 6).toString(), "GIF89a");
});

test("the inbox preview skips the greeting and never cuts an entity in half", () => {
  const out = letterhead({ subject: "s", text: `Hello Pat,\n\n${"&".repeat(200)}` });
  const preview = out.html.match(/<div style="display:none[^>]*>([^<]*)<\/div>/)[1];
  assert.equal(preview, "&amp;".repeat(140));
});

test("mail-bot sends both parts and marks its letters as automatic", async () => {
  const sent = [];
  const send = letterTransport({ transport: { sendMail: async (m) => sent.push(m) }, from: "Switchboard <bot@example.com>", replyTo: "bot@example.com" });
  assert.deepEqual(await send({ to: "pat@example.com", subject: "Hi", body: "Hello Pat,\n\nAll set." }), { status: "sent" });
  assert.match(sent[0].text, /^Hello Pat,\n\nAll set\.\n\n-- \nThanks for your interest in the Switchboard,\n/);
  assert.match(sent[0].html, /All set\./);
  assert.equal(sent[0].headers["Auto-Submitted"], "auto-generated");
  assert.equal(sent[0].headers["Content-Language"], "en");
  assert.equal(sent[0].attachments.length, 1);
});
