import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import jevPlugin, { registerJevAuto } from "./jev-auto/index.mjs";

const assert = NodeAssert;

function setup(disposition, mode = "auto") {
  const reviewed = [];
  const prompts = [];
  const hooks = {};
  const sessionID = "session";
  const source = { type: "tool", messageID: "message", id: "invocation" };
  const ctx = {
    location: { directory: "/workspace" },
    session: {
      get: async () => ({
        permissions:
          mode === "auto" ? [{ action: "t3_jev_review", resource: "*", effect: "ask" }] : [],
      }),
    },
    tool: {
      hook: async (name, callback) => {
        hooks[name] = callback;
      },
    },
    permission: {
      hook: async (name, callback) => {
        hooks[name] = callback;
      },
      assert: async (request) => {
        const evaluation = { ...request, effect: "ask" };
        await hooks.evaluate(evaluation);
        if (evaluation.effect === "deny") throw Error(evaluation.message);
        if (evaluation.effect === "ask") prompts.push(request);
      },
    },
  };
  const review = async (payload) => {
    reviewed.push(payload);
    return { disposition, reason: "Jev decision" };
  };
  const call = {
    sessionID,
    messageID: source.messageID,
    id: source.id,
    tool: "edit",
    agent: "build",
    input: { filePath: "index.ts", oldString: "private old", newString: "private new" },
  };
  const nativeAsk = () => ({
    sessionID,
    source,
    action: "edit",
    resources: ["index.ts"],
    effect: "ask",
  });
  return { ctx, hooks, review, call, nativeAsk, reviewed, prompts };
}

test("reviews calls before execution and reuses their decision for native asks", async () => {
  const { ctx, hooks, review, call, nativeAsk, reviewed, prompts } = setup("allow");
  await registerJevAuto(ctx, review);
  await hooks["execute.before"](call);
  const permission = nativeAsk();
  await hooks.evaluate(permission);
  assert.equal(permission.effect, "allow");
  const external = { ...nativeAsk(), action: "external_directory", resources: ["/*"] };
  await hooks.evaluate(external);
  assert.equal(external.effect, "ask");
  assert.equal(reviewed.length, 1);
  assert.equal(reviewed[0].toolCall.name, "edit");
  assert.deepEqual(reviewed[0].toolCall.locations, [{ path: "/workspace/index.ts" }]);
  assert.doesNotMatch(JSON.stringify(reviewed), /private old|private new/);
  assert.equal(prompts.length, 0);
});

test("asks on malformed decisions and forgets the result when the call ends", async () => {
  const { ctx, hooks, review, call, nativeAsk, prompts } = setup("unknown");
  await registerJevAuto(ctx, review);
  await hooks["execute.before"](call);
  assert.equal(prompts.length, 1);
  await hooks["execute.after"](call);
  const permission = nativeAsk();
  await hooks.evaluate(permission);
  assert.equal(permission.effect, "ask");
});

test("asks once for an MCP call and preserves an existing deny", async () => {
  const { ctx, hooks, review, call, nativeAsk, reviewed, prompts } = setup("ask");
  await registerJevAuto(ctx, review);
  await hooks["execute.before"]({ ...call, tool: "example_mcp", input: { body: "secret" } });
  assert.equal(prompts.length, 1);
  assert.equal(reviewed.length, 1);
  const denied = { ...nativeAsk(), effect: "deny" };
  await hooks.evaluate(denied);
  assert.equal(denied.effect, "deny");
  const permission = nativeAsk();
  await hooks.evaluate(permission);
  assert.equal(permission.effect, "ask");
});

test("blocks a Jev deny and leaves other modes alone", async () => {
  const active = setup("deny");
  await registerJevAuto(active.ctx, active.review);
  await assert.rejects(active.hooks["execute.before"](active.call), /Jev decision/);
  const inactive = setup("deny", "full-access");
  await registerJevAuto(inactive.ctx, inactive.review);
  await inactive.hooks["execute.before"](inactive.call);
  assert.equal(inactive.reviewed.length, 0);
});

test("correlates nested reviews even if OpenCode rewrites the permission source", async () => {
  const { ctx, hooks, review, call, nativeAsk, reviewed, prompts } = setup("deny");
  const assertPermission = ctx.permission.assert;
  ctx.permission.assert = (request) =>
    assertPermission({
      ...request,
      source: { ...request.source, id: "outer-execute" },
    });
  await registerJevAuto(ctx, review);
  await assert.rejects(hooks["execute.before"]({ ...call, codemode: true }), /Jev decision/);
  assert.equal(reviewed.length, 1);
  assert.equal(prompts.length, 0);
  const permission = nativeAsk();
  await hooks.evaluate(permission);
  assert.equal(permission.effect, "ask");
});

test("reuses a nested approval only for matching native resources", async () => {
  const { ctx, hooks, review, call, nativeAsk } = setup("allow");
  const assertPermission = ctx.permission.assert;
  ctx.permission.assert = (request) =>
    assertPermission({
      ...request,
      source: { ...request.source, id: "outer-execute" },
    });
  await registerJevAuto(ctx, review);
  await hooks["execute.before"]({ ...call, codemode: true });
  const permission = nativeAsk();
  permission.source = { ...permission.source, id: "outer-execute" };
  const other = { ...permission, resources: ["other.ts"] };
  await hooks.evaluate(other);
  await hooks.evaluate(permission);
  assert.equal(other.effect, "ask");
  assert.equal(permission.effect, "allow");
});

test("passes shell input only to the local dry run and honors its hard denies", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jev-review-"));
  const operator = NodePath.join(directory, "fake-operator");
  const trace = NodePath.join(directory, "trace");
  const previousOperator = process.env.T3CODE_OPENCODE_JEV_OPERATOR;
  try {
    await NodeFSP.writeFile(
      operator,
      `#!${process.execPath}
const fs = require("node:fs");
const payload = JSON.parse(fs.readFileSync(0, "utf8"));
const dryRun = process.argv.includes("--dry-run");
const command = payload.toolCall.rawInput?.command;
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ dryRun, payload }) + "\\n");
console.log(JSON.stringify(command === "denied command"
  ? { disposition: "deny", source: "deterministic", reason: "Local hard deny" }
  : { disposition: "allow", source: dryRun ? "fallback" : "jev" }));
`,
      { mode: 0o755 },
    );
    process.env.T3CODE_OPENCODE_JEV_OPERATOR = operator;
    const { ctx, hooks, call, prompts } = setup("allow");
    await jevPlugin.setup(ctx);
    await hooks["execute.before"]({
      ...call,
      tool: "shell",
      input: { command: "wc -w private-file" },
    });
    await assert.rejects(
      hooks["execute.before"]({
        ...call,
        id: "different-call",
        tool: "shell",
        input: { command: "denied command" },
      }),
      /Local hard deny/,
    );
    const lines = (await NodeFSP.readFile(trace, "utf8")).trim().split("\n");
    const [local, hosted, denied] = lines.map((line) => JSON.parse(line));
    assert.equal(lines.length, 3);
    assert.equal(local.dryRun, true);
    assert.equal(hosted.dryRun, false);
    assert.equal(denied.dryRun, true);
    assert.equal(hosted.payload.toolCall.args.executable, "wc");
    assert.doesNotMatch(JSON.stringify(hosted), /private-file|rawInput/);
    assert.equal(prompts.length, 0);
  } finally {
    if (previousOperator === undefined) delete process.env.T3CODE_OPENCODE_JEV_OPERATOR;
    else process.env.T3CODE_OPENCODE_JEV_OPERATOR = previousOperator;
    await NodeFSP.rm(directory, { force: true, recursive: true });
  }
});
