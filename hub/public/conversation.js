// Turns what the hub reports for the Conversation tab into what the page shows:
// the thread with the lead, a reply's text in blocks, and Between staff. No DOM
// in here, so it is tested on Node. Everything returned is plain strings,
// numbers and booleans: the page puts them on screen with textContent, and
// nothing here is ever HTML.
//
// Wording follows staff.js: a lead's order is "sent", "started" or "done", never
// a command; times are "3m ago".

import { span } from "./staff.js";

const ago = (at, now) => `${span(now - at)} ago`;

// "waiting: applies a change": a held line, with why when the work order says.
const heldLabel = (item) => `waiting: ${item.command?.risk || "sign-off"}`;

// What a message to the lead (or the hub's follow-up) is doing now.
function turnStatus(item, lead) {
  switch (item.state) {
    case "waiting": return `waiting for ${lead}`;
    case "sent": return "thinking…";
    case "held": return heldLabel(item);
    case "not sent": return item.note ? `not sent: ${item.note}` : "not sent";
    default: return undefined;
  }
}

// An order's label. Its run ending is "done" only when it answered.
function orderLabel(item) {
  switch (item.state) {
    case "held": return heldLabel(item);
    case "ended": return item.command?.endNote === "answered" ? "done" : "failed";
    case "failed": return "could not start";
    default: return item.state ?? ""; // waiting for <name>, sent, started, declined, refused, expired
  }
}

// A result's label, from how the run ended.
const resultLabel = (state) => (state === "answered" ? "done" : state === "could not start" ? state : "failed");

// why: the lead's reason for an order, or the reason an order was refused.
const card = (item, label, canDecide = false) => ({
  to: item.whoName || "unknown", text: item.text || "", why: item.note || "", state: item.state ?? "", label, canDecide, commandId: item.commandId ?? null,
});

// The thread as lines, oldest first, in the order given. A kind this view has
// not heard of is left out. role is the viewer's: only the owner can send or
// decline a held order (the hub checks too).
export function buildThread(items = [], { leadName = null, now = Date.now(), role = null } = {}) {
  const lead = leadName || "the lead";
  const lines = [];
  for (const item of items) {
    const line = { kind: item.kind, who: item.whoName || item.who, time: ago(item.at, now), id: item.id };
    switch (item.kind) {
      case "message": {
        const status = turnStatus(item, lead);
        lines.push({ ...line, text: item.text ?? "", ...(status && { status }) });
        break;
      }
      case "followup": {
        const status = turnStatus(item, lead);
        lines.push({ ...line, who: "Follow-up", text: item.text ?? "", ...(status && { status }) });
        break;
      }
      case "reply":
        // No run behind it, or one that did not answer: the text says what happened.
        lines.push({ ...line, who: item.whoName || "the hub", text: item.text ?? "", ...(item.command?.endNote !== "answered" && { failed: true }) });
        break;
      case "order":
        lines.push({ ...line, who: lead, card: card(item, orderLabel(item), role === "owner" && item.state === "held" && Boolean(item.commandId)) });
        break;
      case "refusal":
        lines.push({ ...line, who: lead, card: card(item, orderLabel(item)) });
        break;
      case "result":
        lines.push({
          ...line, label: resultLabel(item.state), text: item.text ?? "",
          ref: item.state === "answered" && item.commandId ? { kind: "answer", id: item.commandId } : null,
        });
        break;
      case "divider":
        lines.push({ ...line, text: item.text || "started fresh" });
        break;
      default: // a kind this view has not heard of is left out
    }
  }
  return lines;
}

// ---- a reply's text ----
//
// Light formatting only: paragraphs, "-"/"*"/"1." lists and fenced code.
// Returns blocks { type: "p" | "list" | "code", lines }. A code block's lines
// are strings, as written. A paragraph's or list's lines are each a list of
// parts, where a part is a string or { link: "<file>.md" } for a proposal's
// file name, which the page turns into a link to that proposal. A list also
// says whether it is numbered. `<` and `&` mean nothing here.

const OPENS_CODE = /^\s*```[^`]*$/;
const CLOSES_CODE = /^\s*```\s*$/;
const BULLET = /^[-*]\s+(\S.*)$/;
const NUMBERED = /^\d+[.)]\s+(\S.*)$/;
// <role>-<date>-<topic>.md, as the team names its proposals; not README.md or file.md.bak.
const PROPOSAL_FILE = /(?<![A-Za-z0-9._-])[A-Za-z0-9][A-Za-z0-9_-]*-\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+?\.md(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;

function parts(line) {
  const out = [];
  let from = 0;
  for (const found of line.matchAll(PROPOSAL_FILE)) {
    if (found.index > from) out.push(line.slice(from, found.index));
    out.push({ link: found[0] });
    from = found.index + found[0].length;
  }
  if (from < line.length) out.push(line.slice(from));
  return out;
}

export function formatText(text) {
  if (typeof text !== "string") return [];
  const blocks = [];
  let open = null; // the paragraph or list being added to
  let code = null; // the code block being added to
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (code) {
      if (CLOSES_CODE.test(raw)) code = null;
      else code.lines.push(raw);
      continue;
    }
    if (OPENS_CODE.test(raw)) {
      blocks.push(code = { type: "code", lines: [] });
      open = null;
      continue;
    }
    const line = raw.trim();
    if (!line) {
      open = null;
      continue;
    }
    const item = BULLET.exec(line) ?? NUMBERED.exec(line);
    if (item) {
      const ordered = !BULLET.test(line);
      if (open?.type !== "list" || open.ordered !== ordered) blocks.push(open = { type: "list", ordered, lines: [] });
      open.lines.push(parts(item[1]));
    } else {
      if (open?.type !== "p") blocks.push(open = { type: "p", lines: [] });
      open.lines.push(parts(line));
    }
  }
  return blocks;
}

// ---- Between staff ----

// A handoff's state in the thread's words: a run that answered is done, an order
// held waits for sign-off.
const HANDOFF_STATES = { answered: "done", held: "waiting for sign-off" };

// One line each, as GET /api/handoffs gives them. ref says what the line's `›`
// opens ({ kind, id }, or null when there is nothing more to read).
export function buildHandoffLines(items = [], { now = Date.now() } = {}) {
  return items.map((item) => ({
    who: item.who, verb: item.verb, title: item.title ?? "", state: HANDOFF_STATES[item.state] ?? item.state ?? "",
    ref: item.ref ?? null, time: ago(item.at, now),
  }));
}
