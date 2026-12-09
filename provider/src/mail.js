// Email from the console to a tenant's contact, through one SMTP mailbox
// (mail-bot@melltron.services on Hostinger). Replies go back to that mailbox.
//
// transport is anything with sendMail(message) -> { messageId }: nodemailer in
// production, a stand-in in tests. With no transport, mail is off and every
// send is refused with mail_not_configured.

import { createHash } from "node:crypto";
import { append, iso } from "./records.js";
import { letterhead } from "./letterhead.js";
import { renderInstallLetter, sanitizeInstall } from "../../shared/install-report.js";

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const clip = (v, n) => (typeof v === "string" ? v.replace(CONTROL, "").trim().slice(0, n) : "");

// One mailbox for everything the backend sends: console email and mail-bot.
// Set it either way, not both:
//   SMTP_HOST, SMTP_PORT (default 465), SMTP_USER, SMTP_PASS
//   SMTP_URL  smtp://user:pass@host[:587] (STARTTLS required) or smtps://…[:465]
// MAIL_FROM is the From line for both. Replies go to the mailbox's user.
// Returns null when no mailbox is set (or the host form is incomplete): mail
// is then off, console sends are refused and mail-bot keeps its letters.
export async function smtpFromEnv(env) {
  if (env.SMTP_URL && env.SMTP_HOST) throw new Error("set SMTP_URL or SMTP_HOST/SMTP_USER/SMTP_PASS, not both");
  let cfg;
  if (env.SMTP_URL) {
    let url;
    try {
      url = new URL(env.SMTP_URL);
    } catch {
      throw new Error("SMTP_URL is not a URL");
    }
    if (url.protocol !== "smtp:" && url.protocol !== "smtps:") throw new Error("SMTP_URL must start with smtp:// or smtps://");
    if (!url.hostname) throw new Error("SMTP_URL needs a host");
    const secure = url.protocol === "smtps:";
    cfg = { host: url.hostname, port: Number(url.port || (secure ? 465 : 587)), secure, user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) };
  } else {
    if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return null;
    const port = Number(env.SMTP_PORT || 465);
    cfg = { host: env.SMTP_HOST, port, secure: port === 465, user: env.SMTP_USER, pass: env.SMTP_PASS };
  }
  const { default: nodemailer } = await import("nodemailer");
  const transport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    // Without TLS from the first byte, refuse a server that will not STARTTLS.
    requireTLS: !cfg.secure,
    ...(cfg.user ? { auth: { user: cfg.user, pass: cfg.pass } } : {}),
  });
  const replyTo = /^[^\s@]+@[^\s@]+$/.test(cfg.user) ? cfg.user : null;
  return { transport, from: env.MAIL_FROM || (replyTo ? `Switchboard <${replyTo}>` : null), replyTo };
}

// mail-bot's sender, on the same mailbox. smtp is what smtpFromEnv returned;
// with null the letter is held: kept, not sent.
export function letterTransport(smtp) {
  if (!smtp) return async () => ({ status: "held" });
  return async ({ to, subject, body }) => {
    const dressed = letterhead({ subject, text: body });
    await smtp.transport.sendMail({
      from: smtp.from,
      replyTo: smtp.replyTo || undefined,
      to,
      subject,
      ...dressed,
      headers: { ...dressed.headers, "Auto-Submitted": "auto-generated" },
    });
    return { status: "sent" };
  };
}

function row(r) {
  return {
    id: String(r.id),
    to: r.to_address,
    subject: r.subject,
    body: r.body,
    sentBy: r.sent_by,
    state: r.state,
    error: r.error,
    at: iso(r.created_at),
  };
}

export function createMail({ db, transport = null, from = null, replyTo = null }) {
  return {
    enabled: Boolean(transport),
    from,

    async list(tenantId) {
      const res = await db.query("SELECT * FROM messages WHERE tenant_id = $1 ORDER BY id DESC LIMIT 50", [String(tenantId || "")]);
      return { enabled: Boolean(transport), from, messages: res.rows.map(row) };
    },

    // Body: { tenantId, subject, text }. Goes to the tenant's contact email.
    async send({ tenantId, subject, text }, actor) {
      if (!transport) return { error: "mail_not_configured", status: 503 };
      const t = await db.query("SELECT id, contact_name, contact_email, archived_at FROM tenants WHERE id = $1", [String(tenantId || "")]);
      if (!t.rows.length) return { error: "unknown_tenant", status: 404 };
      const tenant = t.rows[0];
      if (tenant.archived_at) return { error: "tenant_archived", status: 409 };
      const cleanSubject = clip(subject, 200).replace(/[\r\n]+/g, " ");
      const body = typeof text === "string" ? text.replace(CONTROL, "").trim().slice(0, 20_000) : "";
      if (!cleanSubject) return { error: "subject_required" };
      if (!body) return { error: "text_required" };

      let state = "sent";
      let error = null;
      let messageId = null;
      try {
        const info = await transport.sendMail({
          from,
          replyTo: replyTo || undefined,
          to: { name: tenant.contact_name, address: tenant.contact_email },
          subject: cleanSubject,
          ...letterhead({ subject: cleanSubject, text: body }),
        });
        messageId = info?.messageId || null;
      } catch (err) {
        state = "failed";
        error = clip(err?.message || String(err), 500);
      }
      const res = await db.query(
        "INSERT INTO messages (tenant_id, to_address, subject, body, sent_by, state, error, message_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *",
        [tenant.id, tenant.contact_email, cleanSubject, body, actor, state, error, messageId],
      );
      const record = await append(db, {
        actor,
        action: state === "sent" ? "mail.send" : "mail.fail",
        target: tenant.id,
        detail: { to: tenant.contact_email, subject: cleanSubject, ...(error ? { error } : {}) },
      });
      const message = row(res.rows[0]);
      if (state === "failed") return { error: "send_failed", status: 502, message, record };
      return { ok: true, message, record };
    },
  };
}

// mail-bot. Emails the tenant's contact while the hub's first installation is
// unfinished, then sends one last letter and stops.
//
// A letter goes out when the report changes, and again every remindMs while
// setup is still open. A failed send is tried again on the next report.
// Without an SMTP transport the letter is stored as "held" so it can be read
// back; it is not thrown away.

const DAY = 24 * 3600_000;
const fingerprint = (kind, clean) => createHash("sha256").update(`${kind}\n${JSON.stringify(clean)}`).digest("hex");

export function createMailBot({ db, transport, clock = Date.now, remindMs = DAY }) {
  const send = transport || (async () => ({ status: "held" }));

  return {
    // tenant is a tenants row. install is the hub's report, sanitized here.
    async consider(tenant, install) {
      const clean = sanitizeInstall(install);
      if (!clean || !tenant?.id || !tenant.contact_email) return { skipped: true };
      const letter = renderInstallLetter(tenant, clean);
      const fp = fingerprint(letter.kind, clean);
      const prev = (await db.query("SELECT kind, fingerprint, status, created_at FROM letters WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", [tenant.id])).rows[0];
      if (prev && prev.status !== "failed") {
        if (clean.setupComplete && prev.kind === "install_done") return { skipped: true };
        if (!clean.setupComplete && prev.kind === "install_progress" && prev.fingerprint === fp) {
          const at = prev.created_at instanceof Date ? prev.created_at.getTime() : Date.parse(prev.created_at);
          if (clock() - at < remindMs) return { skipped: true };
        }
      }
      let status = "failed";
      try {
        const out = await send({ to: tenant.contact_email, subject: letter.subject, body: letter.body });
        status = out?.status === "sent" ? "sent" : "held";
      } catch {
        status = "failed";
      }
      await db.query(
        "INSERT INTO letters (tenant_id, kind, fingerprint, to_email, subject, body, status) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [tenant.id, letter.kind, fp, tenant.contact_email, letter.subject, letter.body, status],
      );
      await append(db, { actor: "backend", actorKind: "backend", action: "mail.send", target: tenant.id, detail: { kind: letter.kind, status } });
      return { status, kind: letter.kind };
    },
  };
}
