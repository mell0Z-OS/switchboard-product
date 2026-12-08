import { readFile } from "node:fs/promises";

const ENDPOINTS = {
  openai: "https://api.openai.com/v1/chat/completions",
  xai: "https://api.x.ai/v1/chat/completions",
};
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_OUTPUT = 2000;
const PREFIX = "Stateless text response (no tools or conversation history):\n";

export function modelConfig(raw, label, expandHome) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} must be an object`);
  if (!["openai", "xai", "local"].includes(raw.provider)) throw new Error(`${label}.provider must be openai, xai, or local`);
  if (typeof raw.model !== "string" || !raw.model.trim() || raw.model.length > 200) throw new Error(`${label}.model is required`);
  if (raw.provider !== "local" && raw.endpoint != null) throw new Error(`${label}.endpoint is only supported for local models`);
  let url;
  try {
    url = new URL(raw.provider === "local" ? raw.endpoint : ENDPOINTS[raw.provider]);
  } catch {
    throw new Error(`${label}.endpoint must be a valid chat completions URL`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label}.endpoint must be an HTTP(S) URL without credentials, query, or fragment`);
  }
  if (raw.apiKeyFile != null && (typeof raw.apiKeyFile !== "string" || !raw.apiKeyFile.trim())) {
    throw new Error(`${label}.apiKeyFile must be a path`);
  }
  if (raw.provider !== "local" && !raw.apiKeyFile) throw new Error(`${label}.apiKeyFile is required`);
  if (raw.apiKeyFile && url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`${label}.endpoint must use HTTPS when sending a key to a non-loopback host`);
  }
  return {
    provider: raw.provider,
    model: raw.model.trim(),
    endpoint: url.toString(),
    apiKeyFile: raw.apiKeyFile ? expandHome(raw.apiKeyFile) : null,
  };
}

async function responseText(res) {
  if (!res.body) throw new Error("empty response");
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("response too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function executeModel(config, message, fetchImpl = fetch) {
  let key = "";
  if (config.apiKeyFile) {
    try {
      key = (await readFile(config.apiKeyFile, "utf8")).trim();
    } catch {
      return { ok: false, output: "Model API key file could not be read on the floor." };
    }
    if (!key || /[\r\n]/.test(key)) return { ok: false, output: "Model API key file is empty or invalid." };
  }
  let res;
  try {
    res = await fetchImpl(config.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
      body: JSON.stringify({ model: config.model, messages: [{ role: "user", content: message }] }),
      redirect: "error",
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) return { ok: false, output: `Model request failed with HTTP ${res.status}.` };
    const body = JSON.parse(await responseText(res));
    const choice = body?.choices?.[0];
    if (choice?.message?.tool_calls?.length || choice?.finish_reason === "tool_calls") {
      return { ok: false, output: "Model requested tools, which are not supported." };
    }
    const text = choice?.message?.content;
    if (typeof text !== "string" || !text.trim()) return { ok: false, output: "Model returned no text response." };
    let output = PREFIX + text.trim();
    if (choice.finish_reason === "length") output += "\n[Model response ended at its length limit.]";
    if (output.length > MAX_OUTPUT) {
      const note = "\n[Response truncated by Switchboard.]";
      let end = MAX_OUTPUT - note.length;
      if (/[\uD800-\uDBFF]/.test(output[end - 1])) end--;
      output = output.slice(0, end) + note;
    }
    return { ok: true, output };
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") return { ok: false, output: "Model request timed out." };
    if (err?.message === "response too large") return { ok: false, output: "Model response exceeded the size limit." };
    return { ok: false, output: "Model request failed or returned invalid JSON." };
  }
}
