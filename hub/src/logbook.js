// The hub's own log, kept in a file it can read back for a diagnostics
// bundle. Everything the serve process writes to its console also goes here.
// The file stays under 512 KB: when it passes that, the newest half is kept.

import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { format } from "node:util";

const MAX = 512 * 1024;

export function startLogbook(file) {
  const write = (level, args) => {
    const line = `${new Date().toISOString()} ${level} ${format(...args).replace(/\n/g, "\n    ")}\n`;
    try {
      appendFileSync(file, line, { mode: 0o600 });
      if (statSync(file).size > MAX) {
        const text = readFileSync(file, "utf8");
        writeFileSync(file, text.slice(text.indexOf("\n", text.length - MAX / 2) + 1), { mode: 0o600 });
      }
    } catch {
      // A full disk must not stop the hub; the console still has the line.
    }
  };
  for (const [name, level] of [["log", "info"], ["error", "error"], ["warn", "warn"]]) {
    const original = console[name].bind(console);
    console[name] = (...args) => {
      original(...args);
      write(level, args);
    };
  }
}

// The last `bytes` of the log, starting at a whole line.
export function tail(file, bytes = 40 * 1024) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return "";
  }
  if (text.length <= bytes) return text;
  return text.slice(text.indexOf("\n", text.length - bytes) + 1);
}
