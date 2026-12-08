import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeCommand, loadConfig, snapshot, tick } from "../floor.mjs";

const base = { machine: "desk", endpoint: "http://hub/api/report", discover: { claudeCode: false, claudeAgents: false, systemd: false } };
const configured = (model, extra = {}) => loadConfig(JSON.stringify({ ...base, ...extra, agents: [{ name: "Text model", model }] }), "/home/test");
const local = { provider: "local", model: "example", endpoint: "http://127.0.0.1:11434/v1/chat/completions" };
const response = (content, finish_reason = "stop") => Response.json({ choices: [{ message: { content }, finish_reason }] });

test("validates model configuration, endpoint and credential boundaries", () => {
  for (const [provider, endpoint] of [["openai", "https://api.openai.com/v1/chat/completions"], ["xai", "https://api.x.ai/v1/chat/completions"]]) {
    const cfg = configured({ provider, model: "test-model", apiKeyFile: "~/key" });
    assert.equal(cfg.agents[0].model.endpoint, endpoint);
    assert.equal(cfg.agents[0].model.apiKeyFile, "/home/test/key");
  }
  assert.throws(() => configured({ provider: "openai", model: "m" }), /apiKeyFile/);
  assert.throws(() => configured({ provider: "xai", model: "m", apiKeyFile: "~/key", endpoint: "https://evil.example" }), /only supported for local/);
  for (const endpoint of ["file:///tmp/x", "http://user:pass@localhost/v1", "http://localhost/v1?key=x", "not a url"]) {
    assert.throws(() => configured({ ...local, endpoint }), /endpoint/);
  }
  assert.throws(() => configured({ ...local, endpoint: "http://other-host/v1", apiKeyFile: "~/key" }), /HTTPS/);
  assert.throws(() => loadConfig(JSON.stringify({ ...base, agents: [{ name: "a", model: local, hooks: { direct: ["x"] } }] })), /cannot be combined/);
});

test("a model work order sends the floor key only to the configured endpoint and returns a visible result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-model-"));
  try {
    const keyFile = join(dir, "key");
    await writeFile(keyFile, "test-secret\n");
    const cfg = configured({ ...local, apiKeyFile: keyFile }, { stateFile: join(dir, "state"), answersDir: join(dir, "answers") });
    await mkdir(cfg.answersDir);
    const reported = await snapshot(cfg);
    assert.deepEqual(reported[0].can, ["direct"]);
    assert.equal(reported[0].answers, undefined);
    assert.match(reported[0].detail, /no tools, conversation history, or delegation/i);
    const calls = [];
    let delivered = false;
    const fetchImpl = async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({ url, headers: options.headers, body, redirect: options.redirect });
      if (url === cfg.agents[0].model.endpoint) return response("The answer.");
      const commands = body.agents && !delivered
        ? (delivered = true, [{ id: "cmd_1", agent: "Text model", action: "direct", message: "Explain this" }])
        : [];
      return Response.json({ ok: true, commands });
    };
    await tick(cfg, "hub-secret", { inflight: {}, results: {} }, { fetchImpl });
    const modelCall = calls.find((c) => c.url === local.endpoint);
    assert.equal(modelCall.headers.authorization, "Bearer test-secret");
    assert.equal(modelCall.redirect, "error");
    assert.deepEqual(modelCall.body, { model: "example", messages: [{ role: "user", content: "Explain this" }] });
    const hubCalls = calls.filter((c) => c.url === cfg.endpoint);
    assert.ok(hubCalls.some((c) => c.body.acks?.includes("cmd_1")));
    assert.ok(hubCalls.some((c) => c.body.results?.[0]?.output.includes("The answer.")));
    assert.ok(!JSON.stringify(hubCalls).includes("test-secret"));
    assert.ok(!(await readFile(cfg.stateFile, "utf8")).includes("test-secret"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("local HTTP endpoint handles real requests without following redirects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-model-http-"));
  const keyFile = join(dir, "key");
  await writeFile(keyFile, "local-secret");
  let redirects = 0;
  const server = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/target" }).end();
    } else if (req.url === "/target") {
      redirects++;
      res.end();
    } else {
      assert.equal(req.headers.authorization, "Bearer local-secret");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "Local answer" }, finish_reason: "stop" }] }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const root = `http://127.0.0.1:${server.address().port}`;
    const command = { action: "direct", id: "cmd_real", message: "Question" };
    const agent = configured({ ...local, apiKeyFile: keyFile, endpoint: `${root}/v1/chat/completions` }).agents[0];
    assert.match((await executeCommand(command, agent)).output, /Local answer/);
    const redirected = configured({ ...local, apiKeyFile: keyFile, endpoint: `${root}/redirect` }).agents[0];
    assert.equal((await executeCommand(command, redirected)).ok, false);
    assert.equal(redirects, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("model failures, tool requests, timeouts, and truncation are explicit", async () => {
  const agent = configured(local).agents[0];
  const run = (fetchImpl, command = {}) => executeCommand({ id: "cmd_1", action: "direct", message: "Hi", ...command }, agent, { fetchImpl });
  assert.match((await run(async () => new Response("secret error", { status: 401 }))).output, /HTTP 401/);
  assert.match((await run(async () => { throw Object.assign(new Error("secret"), { name: "TimeoutError" }); })).output, /timed out/);
  assert.match((await run(async () => new Response("bad json"))).output, /invalid JSON/);
  assert.match((await run(async () => Response.json({ choices: [{ message: { tool_calls: [{}] } }] }))).output, /tools.*not supported/);
  assert.match((await run(async () => response(""))).output, /no text/);
  assert.match((await run(async () => new Response("x".repeat(256 * 1024 + 1)))).output, /size limit/);
  const long = await run(async () => response("a".repeat(3000)));
  assert.equal(long.ok, true);
  assert.ok(long.output.length <= 2000);
  assert.match(long.output, /truncated/);
  assert.match((await run(async () => response("short", "length"))).output, /length limit/);
  assert.match((await run(() => { throw new Error("should not call"); }, { conversation: "message" })).output, /cannot participate/);
  assert.match((await executeCommand({ action: "stop" }, agent)).output, /no stop hook/);
});
