// Email from the console to a tenant's contact, through one SMTP mailbox
// (mail-bot@melltron.services on Hostinger). Replies go back to that mailbox.
//
// transport is anything with sendMail(message) -> { messageId }: nodemailer in
// production, a stand-in in tests. With no transport, mail is off and every
// send is refused with mail_not_configured.

import { createHash } from "node:crypto";
import { append, iso } from "./records.js";
import { renderInstallLetter, sanitizeInstall } from "../../shared/install-report.js";

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const clip = (v, n) => (typeof v === "string" ? v.replace(CONTROL, "").trim().slice(0, n) : "");

// From the environment: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM.
// Returns null when the host, user or password is missing.
export async function smtpFromEnv(env) {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return null;
  const { default: nodemailer } = await import("nodemailer");
  const port = Number(env.SMTP_PORT || 465);
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
  });
  return { transport, from: env.MAIL_FROM || `Switchboard <${env.SMTP_USER}>`, replyTo: env.SMTP_USER };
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
          text: body,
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
