import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, tick } from "../../floor/floor.mjs";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { Site } from "../src/site.js";
import { createApp } from "../src/app.js";

test("model staff responds through a real Hub work order but cannot lead", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-model-integration-"));
  const db = openDb(":memory:");
  try {
    const token = "floor-token-01234567890123456789";
    const keyFile = join(dir, "key");
    await writeFile(keyFile, "model-secret");
    const auth = new Auth(db, {});
    auth.importFloor("desk", token);
    await auth.addUser({ username: "owner", displayName: "Owner", role: "owner", password: "correct horse battery" });
    const registry = new Registry(db);
    const app = createApp({ registry, auth, site: new Site(db) });
    const call = (path, init) => app.fetch(new Request(`http://hub${path}`, init), { remoteAddress: "192.168.1.50" });
    const json = { "content-type": "application/json" };
    const login = await call("/api/login", { method: "POST", headers: json, body: JSON.stringify({ username: "owner", password: "correct horse battery" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const post = (path, body) => call(path, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify(body) });
    const cfg = loadConfig(JSON.stringify({
      machine: "desk", endpoint: "http://hub/api/report", stateFile: join(dir, "state"),
      discover: { claudeCode: false, claudeAgents: false, systemd: false },
      agents: [{ name: "Text model", model: { provider: "local", model: "test", endpoint: "http://localhost/v1/chat/completions", apiKeyFile: keyFile } }],
    }));
    const hubBodies = [];
    const fetchImpl = (url, opts) => {
      if (url === cfg.endpoint) {
        hubBodies.push(opts.body);
        return app.fetch(new Request(url, opts), { remoteAddress: "192.168.1.50" });
      }
      assert.equal(opts.headers.authorization, "Bearer model-secret");
      return Response.json({ choices: [{ message: { content: "A useful answer" }, finish_reason: "stop" }] });
    };
    const state = { inflight: {}, results: {} };
    await tick(cfg, token, state, { fetchImpl });
    assert.equal((await post("/api/profile", { id: "desk/text-model", kind: "staff" })).status, 200);
    const lead = await post("/api/settings/lead", { agentId: "desk/text-model" });
    assert.equal((await lead.json()).error, "no_answers");
    const order = await (await post("/api/commands", { action: "direct", agentId: "desk/text-model", message: "Explain this" })).json();
    assert.equal(order.ok, true);
    await tick(cfg, token, state, { fetchImpl });
    const history = await (await call("/api/commands", { headers: { cookie } })).json();
    assert.equal(history.commands[0].state, "done");
    assert.match(history.commands[0].output, /Stateless text response.*\nA useful answer/);
    assert.ok(!hubBodies.join("").includes("model-secret"));
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
