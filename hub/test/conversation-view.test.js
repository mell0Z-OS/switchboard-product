// The Conversation tab's view logic (public/conversation.js), which has no DOM in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHandoffLines, buildThread, formatText, textKept } from "../public/conversation.js";

const NOW = 10_000_000;
const LEAD = "chief-of-staff";
const item = (kind, extra = {}) => ({
  seq: 1, id: `cv_${kind}`, at: NOW - 60_000, kind, who: "ethan", whoName: "Ethan", text: null, note: null, parent: null,
  state: null, commandId: null, command: null, ...extra,
});
const cmd = (extra = {}) => ({ state: "done", risk: null, output: "started", endedAt: null, endNote: null, ...extra });
const order = (state, extra = {}) =>
  item("order", { who: "hq/fleet-steward", whoName: "fleet-steward", text: "Check the timers", note: "the brief looked stale", state, commandId: "cmd_1", ...extra });
const thread = (items, extra = {}) => buildThread(items, { leadName: LEAD, now: NOW, role: "owner", ...extra });
const one = (it, extra) => thread([it], extra)[0];

test("a person's message is a line from them with its text and age", () => {
  const line = one(item("message", { text: "Why did the timers skip?", state: "answered" }));
  assert.equal(line.kind, "message");
  assert.equal(line.who, "Ethan");
  assert.equal(line.text, "Why did the timers skip?");
  assert.equal(line.time, "1m ago");
  assert.equal(line.id, "cv_message");
  assert.equal(line.status, undefined);
});

test("a message waits for the lead, or the lead is thinking, or it waits for sign-off", () => {
  assert.equal(one(item("message", { text: "hi", state: "waiting" })).status, `waiting for ${LEAD}`);
  assert.equal(one(item("message", { text: "hi", state: "sent", commandId: "cmd_1", command: cmd({ state: "acked" }) })).status, "thinking…");
  assert.equal(one(item("message", { text: "hi", state: "sent", commandId: "cmd_1", command: cmd({ state: "done" }) })).status, "thinking…");
  assert.equal(one(item("message", { text: "hi", state: "held", commandId: "cmd_1", command: cmd({ state: "pending", risk: "may ship or install a change" }) })).status, "waiting: may ship or install a change");
  assert.equal(one(item("message", { text: "hi", state: "held", commandId: "cmd_1", command: cmd({ state: "pending" }) })).status, "waiting: sign-off");
  assert.equal(one(item("message", { text: "hi", state: "not sent", note: "lead changed" })).status, "not sent: lead changed");
  assert.equal(one(item("message", { text: "hi", state: "failed" })).status, undefined);
});

test("without a lead's name a waiting message still says who it waits for", () => {
  assert.equal(one(item("message", { text: "hi", state: "waiting" }), { leadName: null }).status, "waiting for the lead");
});

test("the lead's reply is a line from the lead, flagged when the run did not answer", () => {
  const answered = one(item("reply", { who: "hq/chief-of-staff", whoName: LEAD, text: "They ran.", command: cmd({ endedAt: NOW - 1000, endNote: "answered" }) }));
  assert.equal(answered.kind, "reply");
  assert.equal(answered.who, LEAD);
  assert.equal(answered.text, "They ran.");
  assert.equal(answered.failed, undefined);

  const ended = one(item("reply", { who: "hq/chief-of-staff", whoName: LEAD, text: "Ended without an answer · last log", command: cmd({ endedAt: NOW - 1000, endNote: "ended without an answer" }) }));
  assert.equal(ended.failed, true);
  const declined = one(item("reply", { who: "hq/chief-of-staff", whoName: LEAD, text: "owner said no", command: cmd({ state: "declined" }) }));
  assert.equal(declined.failed, true);
  // Written by the hub itself, with no run behind it.
  const hub = one(item("reply", { who: "hub", whoName: null, text: "The message is no longer kept." }));
  assert.equal(hub.failed, true);
  assert.equal(hub.who, "the hub");
});

test("an order is a card with who it is for, its text and the lead's why", () => {
  const line = one(order("sent"));
  assert.equal(line.kind, "order");
  assert.equal(line.who, LEAD);
  assert.deepEqual(line.card, {
    to: "fleet-steward", text: "Check the timers", why: "the brief looked stale", state: "sent", label: "sent", canDecide: false, commandId: "cmd_1",
  });
  assert.equal(one(order("sent", { note: null })).card.why, "");
});

test("each state an order can be in has its label", () => {
  const label = (state, extra) => one(order(state, extra)).card.label;
  assert.equal(label("waiting for fleet-steward", { commandId: null }), "waiting for fleet-steward");
  assert.equal(label("sent", { command: cmd({ state: "queued" }) }), "sent");
  assert.equal(label("held", { command: cmd({ state: "pending", risk: "applies a change" }) }), "waiting: applies a change");
  assert.equal(label("held", { command: cmd({ state: "pending", risk: "written while summing up results" }) }), "waiting: written while summing up results");
  assert.equal(label("held", { command: null }), "waiting: sign-off");
  assert.equal(label("started", { command: cmd() }), "started");
  assert.equal(label("ended", { command: cmd({ endedAt: NOW, endNote: "answered" }) }), "done");
  assert.equal(label("ended", { command: cmd({ endedAt: NOW, endNote: "ended without an answer" }) }), "failed");
  assert.equal(label("ended", { command: cmd({ endedAt: NOW, endNote: "no answer after 2 hours" }) }), "failed");
  assert.equal(label("failed", { command: cmd({ state: "failed" }) }), "could not start");
  assert.equal(label("failed", { commandId: null, command: null }), "could not start");
  assert.equal(label("declined", { command: cmd({ state: "declined" }) }), "declined");
  // A state this view has not heard of is shown as it is.
  assert.equal(label("paused"), "paused");
});

test("only the owner can send or decline a held order", () => {
  const held = order("held", { command: cmd({ state: "pending", risk: "applies a change" }) });
  assert.equal(one(held, { role: "owner" }).card.canDecide, true);
  assert.equal(one(held, { role: "manager" }).card.canDecide, false);
  assert.equal(one(held, { role: undefined }).card.canDecide, false);
  // Once it is no longer held there is nothing to decide.
  assert.equal(one(order("sent", { command: cmd({ state: "queued" }) }), { role: "owner" }).card.canDecide, false);
  assert.equal(one(order("started", { command: cmd() }), { role: "owner" }).card.canDecide, false);
});

test("an order the hub refused or let expire is a card too, with the reason", () => {
  const refused = one(item("refusal", { who: "hq/chief-of-staff", whoName: "nobody", text: "Do a thing", state: "refused", note: "no member of staff named nobody" }));
  assert.equal(refused.kind, "refusal");
  assert.deepEqual(refused.card, {
    to: "nobody", text: "Do a thing", why: "no member of staff named nobody", state: "refused", label: "refused", canDecide: false, commandId: null,
  });
  const expired = one(item("refusal", { who: "hq/chief-of-staff", whoName: "sentinel", text: "Audit", state: "expired", note: "older than 10 minutes" }));
  assert.equal(expired.card.label, "expired");
  const unnamed = one(item("refusal", { who: "hq/chief-of-staff", whoName: null, text: null, state: "refused", note: "needs to and text" }));
  assert.equal(unnamed.card.to, "unknown");
  assert.equal(unnamed.card.text, "");
});

test("a result is a line from the member of staff: done, failed or could not start", () => {
  const done = one(item("result", { who: "hq/fleet-steward", whoName: "fleet-steward", text: "timers ran at 02:00 and 03:00", state: "answered", commandId: "cmd_1" }));
  assert.equal(done.kind, "result");
  assert.equal(done.who, "fleet-steward");
  assert.equal(done.label, "done");
  assert.equal(done.text, "timers ran at 02:00 and 03:00");
  assert.deepEqual(done.ref, { kind: "answer", id: "cmd_1" });

  const quiet = one(item("result", { whoName: "fleet-steward", text: "Ended without an answer · last log", state: "ended without an answer", commandId: "cmd_1" }));
  assert.equal(quiet.label, "failed");
  assert.equal(quiet.ref, null);
  assert.equal(one(item("result", { whoName: "sentinel", text: "No answer after 2 hours", state: "no answer after 2 hours", commandId: "cmd_2" })).label, "failed");
  const never = one(item("result", { whoName: "operator", text: "Could not be sent: offline", state: "could not start" }));
  assert.equal(never.label, "could not start");
  assert.equal(never.ref, null);
});

test("the follow-up is a small system line and a divider says it started fresh", () => {
  const followup = one(item("followup", { who: "hub:followup", whoName: null, text: "Results of the orders from your reply:\n- fleet-steward: answered: ok", state: "waiting" }));
  assert.equal(followup.kind, "followup");
  assert.equal(followup.who, "Follow-up");
  assert.equal(followup.status, `waiting for ${LEAD}`);
  assert.equal(one(item("followup", { who: "hub:followup", text: "x", state: "sent", commandId: "cmd_1", command: cmd() })).status, "thinking…");

  const divider = one(item("divider", { text: "started fresh" }));
  assert.equal(divider.kind, "divider");
  assert.equal(divider.who, "Ethan");
  assert.equal(divider.text, "started fresh");
});

test("the thread keeps the order it was given and skips kinds it does not know", () => {
  const lines = thread([
    item("message", { id: "cv_a", text: "one", state: "answered" }),
    item("mystery", { id: "cv_b" }),
    item("reply", { id: "cv_c", whoName: LEAD, text: "two" }),
  ]);
  assert.deepEqual(lines.map((l) => l.id), ["cv_a", "cv_c"]);
  assert.deepEqual(thread([]), []);
});

test("formatting never yields HTML", () => {
  const blocks = formatText("<script>x</script>\n- a\n```\ncode\n```");
  assert.deepEqual(blocks, [
    { type: "p", lines: [["<script>x</script>"]] },
    { type: "list", ordered: false, lines: [["a"]] },
    { type: "code", lines: ["code"] },
  ]);
  // Markup stays text wherever it appears, and is never split or decoded.
  const tricky = formatText("<img src=x onerror=alert(1)> &amp; <b>hi</b>\n- <i>x</i>\n```html\n<div>&lt;</div>\n```");
  assert.deepEqual(tricky, [
    { type: "p", lines: [["<img src=x onerror=alert(1)> &amp; <b>hi</b>"]] },
    { type: "list", ordered: false, lines: [["<i>x</i>"]] },
    { type: "code", lines: ["<div>&lt;</div>"] },
  ]);
  const walk = (v) => (Array.isArray(v) ? v.every(walk) : typeof v === "string" || typeof v === "boolean" || (v && typeof v === "object" && Object.values(v).every(walk)));
  assert.ok(walk(blocks) && walk(tricky));
});

test("text is split into paragraphs, lists and code", () => {
  const text = [
    "First line", "still the first paragraph", "", "", "Second paragraph",
    "- one", "* two", "",
    "1. step", "2) next", "",
    "```sh", "systemctl status x", "", "  indented", "```", "after",
  ].join("\n");
  assert.deepEqual(formatText(text), [
    { type: "p", lines: [["First line"], ["still the first paragraph"]] },
    { type: "p", lines: [["Second paragraph"]] },
    { type: "list", ordered: false, lines: [["one"], ["two"]] },
    { type: "list", ordered: true, start: 1, lines: [["step"], ["next"]] },
    { type: "code", lines: ["systemctl status x", "", "  indented"] },
    { type: "p", lines: [["after"]] },
  ]);
});

test("odd text is kept, not lost or guessed at", () => {
  assert.deepEqual(formatText(""), []);
  assert.deepEqual(formatText("   \n\n "), []);
  assert.deepEqual(formatText(null), []);
  assert.deepEqual(formatText(undefined), []);
  assert.deepEqual(formatText(42), []);
  // A fence never closed runs to the end.
  assert.deepEqual(formatText("```\nleft open\nmore"), [{ type: "code", lines: ["left open", "more"] }]);
  // Windows line endings.
  assert.deepEqual(formatText("a\r\n- b\r\n"), [{ type: "p", lines: [["a"]] }, { type: "list", ordered: false, lines: [["b"]] }]);
  // Bold and a dash with no space after are not lists.
  assert.deepEqual(formatText("**bold** text\n-no list\n*also not"), [{ type: "p", lines: [["**bold** text"], ["-no list"], ["*also not"]] }]);
  // A list changing from bullets to numbers starts another list.
  assert.deepEqual(formatText("- a\n1. b"), [{ type: "list", ordered: false, lines: [["a"]] }, { type: "list", ordered: true, start: 1, lines: [["b"]] }]);
});

test("proposal file names become links", () => {
  const [p, list] = formatText("See sentinel-2026-11-25-ufw.md and fleet-steward-2026-11-25-persistent-journal.md.\n- Approve operator-2026-12-01-close-port-7420.md now");
  assert.deepEqual(p.lines, [[
    "See ", { link: "sentinel-2026-11-25-ufw.md" }, " and ", { link: "fleet-steward-2026-11-25-persistent-journal.md" }, ".",
  ]]);
  assert.deepEqual(list.lines, [["Approve ", { link: "operator-2026-12-01-close-port-7420.md" }, " now"]]);
  // Quoted, in a path, or bare at the start of a line.
  assert.deepEqual(formatText("`sentinel-2026-11-25-ufw.md`")[0].lines, [["`", { link: "sentinel-2026-11-25-ufw.md" }, "`"]]);
  assert.deepEqual(formatText("proposals/sentinel-2026-11-25-ufw.md")[0].lines, [["proposals/", { link: "sentinel-2026-11-25-ufw.md" }]]);
  assert.deepEqual(formatText("sentinel-2026-11-25-ufw.md")[0].lines, [[{ link: "sentinel-2026-11-25-ufw.md" }]]);
});

test("only names that follow the proposals' naming are links, and never inside code", () => {
  // Not <role>-<date>-<topic>.md, or not ending in .md.
  assert.deepEqual(formatText("README.md OPERATING.md notes-2026-11-25.md sentinel-2026-11-25-ufw.md.bak sentinel-2026-11-25-ufw.mdx")[0].lines, [
    ["README.md OPERATING.md notes-2026-11-25.md sentinel-2026-11-25-ufw.md.bak sentinel-2026-11-25-ufw.mdx"],
  ]);
  assert.deepEqual(formatText("```\nsentinel-2026-11-25-ufw.md\n```"), [{ type: "code", lines: ["sentinel-2026-11-25-ufw.md"] }]);
});

test("a very long line of dashes is not slow to format", () => {
  const started = Date.now();
  formatText(`${"a-".repeat(2000)}.md ${"a-1234-".repeat(600)}`);
  assert.ok(Date.now() - started < 1000);
});

test("a handoff becomes a line: who, verb, title, state, what it opens and how long ago", () => {
  const lines = buildHandoffLines([
    { at: NOW - 90_000, who: "sentinel", verb: "posted a report", title: "UFW audit on HQ", ref: { kind: "report", id: "hq/sentinel/ufw.md" } },
    { at: NOW - 3_600_000, who: "sentinel", verb: "proposed", title: "Close port 7420", state: "medium", ref: { kind: "proposal", id: "hq/sentinel-2026-11-25-ufw.md" } },
    { at: NOW - 30_000, who: "Ethan", verb: "approved", title: "Close port 7420", ref: { kind: "proposal", id: "hq/x.md" } },
    { at: NOW - 2000, who: "sentinel", verb: "withdrew", title: "Old", ref: null },
  ], { now: NOW });
  assert.deepEqual(lines, [
    { who: "sentinel", verb: "posted a report", title: "UFW audit on HQ", state: "", ref: { kind: "report", id: "hq/sentinel/ufw.md" }, time: "1m ago" },
    { who: "sentinel", verb: "proposed", title: "Close port 7420", state: "medium", ref: { kind: "proposal", id: "hq/sentinel-2026-11-25-ufw.md" }, time: "1h ago" },
    { who: "Ethan", verb: "approved", title: "Close port 7420", state: "", ref: { kind: "proposal", id: "hq/x.md" }, time: "30s ago" },
    { who: "sentinel", verb: "withdrew", title: "Old", state: "", ref: null, time: "2s ago" },
  ]);
});

test("a handoff's state reads as the thread would say it", () => {
  const state = (verb, s, extra = {}) => buildHandoffLines([{ at: NOW, who: "x", verb, title: "t", state: s, ref: null, ...extra }], { now: NOW })[0].state;
  assert.equal(state("→ operator", "sent"), "sent");
  assert.equal(state("→ operator", "held"), "waiting for sign-off");
  assert.equal(state("→ operator", "waiting for operator"), "waiting for operator");
  assert.equal(state("started", "could not start"), "could not start");
  assert.equal(state("ended", "answered", { ref: { kind: "answer", id: "cmd_1" } }), "done");
  assert.equal(state("ended", "ended without an answer"), "ended without an answer");
  assert.equal(state("ended", "no answer after 2 hours"), "no answer after 2 hours");
  assert.equal(state("started", undefined), "");
});

test("the feed has no lines when there are no handoffs, and a line with no age field is not dropped", () => {
  assert.deepEqual(buildHandoffLines([]), []);
  assert.deepEqual(buildHandoffLines(), []);
  const [line] = buildHandoffLines([{ at: NOW, who: "a", verb: "started" }], { now: NOW });
  assert.equal(line.title, "");
  assert.equal(line.ref, null);
  assert.equal(line.time, "0s ago");
});

test("a message the floor has not picked up yet is sent, not thinking", () => {
  const sent = (kind, state) => one(item(kind, { who: "ethan", text: "hi", state: "sent", commandId: "cmd_1", command: cmd({ state }) })).status;
  assert.equal(sent("message", "queued"), "sent");
  assert.equal(sent("followup", "queued"), "sent");
  assert.equal(sent("message", "acked"), "thinking…");
  assert.equal(sent("followup", "acked"), "thinking…");
  assert.equal(sent("message", "done"), "thinking…");
  // No work order to look at: say no more than it is.
  assert.equal(one(item("message", { text: "hi", state: "sent" })).status, "sent");
});

test("a held message or follow-up carries what the owner needs to send or decline it", () => {
  const held = (kind, extra) => item(kind, { text: "deploy the fix", state: "held", commandId: "cmd_9", command: cmd({ state: "pending", risk: "may ship or install a change" }), ...extra });
  for (const kind of ["message", "followup"]) {
    const owner = one(held(kind), { role: "owner" });
    assert.equal(owner.commandId, "cmd_9", kind);
    assert.equal(owner.canDecide, true, kind);
    assert.equal(owner.status, "waiting: may ship or install a change", kind);
    assert.equal(one(held(kind), { role: "manager" }).canDecide, false, kind);
    assert.equal(one(held(kind), { role: undefined }).canDecide, false, kind);
    assert.equal(one(held(kind), { role: "manager" }).commandId, "cmd_9", kind);
    // Nothing to decide once it is sent, or before it has a work order.
    assert.equal(one(held(kind, { state: "sent", command: cmd({ state: "queued" }) }), { role: "owner" }).canDecide, false, kind);
    const waiting = one(held(kind, { state: "waiting", commandId: null, command: null }), { role: "owner" });
    assert.deepEqual([waiting.canDecide, waiting.commandId], [false, null], kind);
  }
});

test("a loose list, with blank lines between its items, is one list", () => {
  assert.deepEqual(formatText("1. one\n\n2. two\n\n\n3. three"), [{ type: "list", ordered: true, start: 1, lines: [["one"], ["two"], ["three"]] }]);
  assert.deepEqual(formatText("- a\n\n* b"), [{ type: "list", ordered: false, lines: [["a"], ["b"]] }]);
  // Anything else between the items ends the list.
  assert.deepEqual(formatText("- a\n\nthen\n\n- b"), [
    { type: "list", ordered: false, lines: [["a"]] }, { type: "p", lines: [["then"]] }, { type: "list", ordered: false, lines: [["b"]] },
  ]);
  assert.deepEqual(formatText("- a\n\n1. b"), [{ type: "list", ordered: false, lines: [["a"]] }, { type: "list", ordered: true, start: 1, lines: [["b"]] }]);
  assert.deepEqual(formatText("- a\n\n"), [{ type: "list", ordered: false, lines: [["a"]] }]);
});

test("a numbered list that something interrupts goes on from where it was", () => {
  assert.deepEqual(formatText("1. Run this\n```\nsystemctl restart x\n```\n2. Check it\n\nSo far so good.\n\n3) Done"), [
    { type: "list", ordered: true, start: 1, lines: [["Run this"]] },
    { type: "code", lines: ["systemctl restart x"] },
    { type: "list", ordered: true, start: 2, lines: [["Check it"]] },
    { type: "p", lines: [["So far so good."]] },
    { type: "list", ordered: true, start: 3, lines: [["Done"]] },
  ]);
  assert.deepEqual(formatText("7. seven\n8. eight")[0].start, 7);
  // Up to nine digits make a number; more is not a list.
  assert.deepEqual(formatText("123456789. ok")[0].start, 123456789);
  assert.equal(formatText("1234567890. not a list")[0].type, "p");
});

test("a lead order that failed with no work order reads as the thread says it", () => {
  const [line] = buildHandoffLines([{ at: NOW, who: "chief-of-staff (lead)", verb: "→ operator", title: "Instructions: x", state: "failed", ref: null }], { now: NOW });
  assert.equal(line.state, "could not start");
});

test("a message or order signed off while its recipient is busy says it waits for them", () => {
  const status = one(item("message", { text: "hi", state: "sent", commandId: "cmd_1", command: cmd({ state: "approved" }) })).status;
  assert.equal(status, `waiting for ${LEAD}`);
  assert.equal(one(order("waiting for fleet-steward", { command: cmd({ state: "approved" }) })).card.label, "waiting for fleet-steward");
});

test("only a run's answer is kept once read; a report or proposal is read again each time it is opened", () => {
  assert.equal(textKept({ kind: "answer", id: "cmd_1" }), true);
  assert.equal(textKept({ kind: "report", id: "hq/sentinel/a.md" }), false);
  assert.equal(textKept({ kind: "proposal", id: "hq/a.md" }), false);
  assert.equal(textKept(null), false);
});
