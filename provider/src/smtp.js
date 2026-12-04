// A small SMTP sender for mail-bot. smtp:// uses STARTTLS and refuses a server
// that does not offer it. smtps:// is TLS from the first byte.
//
// upgrade is injectable so a test can speak the dialogue without a certificate.

import net from "node:net";
import tls from "node:tls";
import addressparser from "nodemailer/lib/addressparser/index.js";

export function parseSmtpUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("SMTP_URL is not a URL");
  }
  if (url.protocol !== "smtp:" && url.protocol !== "smtps:") throw new Error("SMTP_URL must start with smtp:// or smtps://");
  const port = Number(url.port || (url.protocol === "smtps:" ? 465 : 587));
  if (!url.hostname || !Number.isInteger(port)) throw new Error("SMTP_URL needs a host");
  return {
    host: url.hostname,
    port,
    secure: url.protocol === "smtps:",
    user: decodeURIComponent(url.username),
    pass: decodeURIComponent(url.password),
  };
}

const dotStuff = (body) => String(body).replace(/\r?\n/g, "\r\n").split("\r\n").map((line) => (line.startsWith(".") ? `.${line}` : line)).join("\r\n");

// Listens from the moment it is attached, so a greeting that arrives before
// the caller asks for it is not lost. stop() removes the listener.
function reader(socket) {
  let buf = "";
  const waiters = [];
  const onData = (chunk) => {
    buf += chunk.toString("utf8");
    pump();
  };
  const pump = () => {
    if (!waiters.length) return;
    const lines = buf.split(/\r?\n/);
    const done = lines.slice(0, -1);
    const last = done[done.length - 1];
    if (last && /^\d{3} /.test(last)) {
      buf = lines.at(-1);
      const reply = `${done.join("\r\n")}\r\n`;
      waiters.shift()(null, reply);
      pump();
    }
  };
  socket.on("data", onData);
  return {
    stop() {
      socket.off("data", onData);
    },
    reply() {
      return new Promise((resolve, reject) => {
        waiters.push((err, reply) => (err ? reject(err) : resolve(reply)));
        pump();
      });
    },
  };
}

async function command(io, line) {
  io.socket.write(`${line}\r\n`);
  const reply = await io.read.reply();
  const code = Number(reply.slice(0, 3));
  if (code >= 400) throw new Error(`mail server refused (${code})`);
  return reply;
}

function header(value) {
  return String(value).replace(/[\r\n]+/g, " ").slice(0, 200);
}

// Sends one plain-text letter. Resolves when the server accepts it.
export async function sendSmtp({ url, from, to, subject, body, timeoutMs = 15_000, upgrade }) {
  if (!from) throw new Error("MAIL_FROM is not set");
  const addresses = addressparser(from);
  if (addresses.length !== 1 || !addresses[0].address || /[<>\r\n]/.test(addresses[0].address)) throw new Error("MAIL_FROM must contain one address");
  const fromAddress = addresses[0].address;
  const cfg = parseSmtpUrl(url);
  const connect = cfg.secure
    ? () => tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
    : () => net.connect({ host: cfg.host, port: cfg.port });
  let socket = connect();
  let io = { socket, read: reader(socket) };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("mail server timed out"));
    }, timeoutMs);
    const ready = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.once(cfg.secure ? "secureConnect" : "connect", ready);
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  const finish = () => {
    io.read.stop();
    io.socket.end();
  };
  try {
    const greet = await io.read.reply();
    if (!greet.startsWith("220")) throw new Error("mail server did not greet");
    let hello = await command(io, "EHLO switchboard");
    if (!cfg.secure) {
      if (!/^250[ -].*STARTTLS/im.test(hello)) throw new Error("mail server did not offer STARTTLS");
      await command(io, "STARTTLS");
      io.read.stop();
      socket = await (upgrade || ((plain) => new Promise((resolve, reject) => {
        const s = tls.connect({ socket: plain, servername: cfg.host });
        s.once("secureConnect", () => resolve(s));
        s.once("error", reject);
      })))(socket);
      io = { socket, read: reader(socket) };
      hello = await command(io, "EHLO switchboard");
    }
    if (cfg.user) {
      if (!/^250[ -].*AUTH/im.test(hello)) throw new Error("mail server did not offer AUTH");
      await command(io, "AUTH LOGIN");
      await command(io, Buffer.from(cfg.user).toString("base64"));
      await command(io, Buffer.from(cfg.pass).toString("base64"));
    }
    await command(io, `MAIL FROM:<${header(fromAddress)}>`);
    await command(io, `RCPT TO:<${header(to)}>`);
    await command(io, "DATA");
    const text = [
      `From: ${header(from)}`,
      `To: ${header(to)}`,
      `Subject: ${header(subject)}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      dotStuff(body),
      ".",
    ].join("\r\n");
    io.socket.write(`${text}\r\n`);
    const accepted = await io.read.reply();
    if (!accepted.startsWith("250")) throw new Error("mail server did not accept the letter");
    await command(io, "QUIT").catch(() => {});
  } finally {
    finish();
  }
}

// The transport mail-bot uses. With no SMTP_URL the letter is kept and not sent.
export function transportFromEnv(env = process.env) {
  if (!env.SMTP_URL) return async () => ({ status: "held" });
  return (letter) => sendSmtp({ url: env.SMTP_URL, from: env.MAIL_FROM, ...letter }).then(() => ({ status: "sent" }));
}
