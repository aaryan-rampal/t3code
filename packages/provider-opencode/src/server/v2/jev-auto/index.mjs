import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const reviewAction = "t3_jev_review";
const fileTools = new Set(["read", "edit", "write", "glob", "grep", "list"]);
const shellTools = new Set(["shell", "bash"]);

function callKey(sessionID, id) {
  return JSON.stringify([sessionID, id]);
}

function shellExecutable(command) {
  if (typeof command !== "string") return undefined;
  // A compound or expanded command cannot be described by its first executable.
  return command.trim().match(/^([a-zA-Z][\w+-]*)(?:[ \t]+[\w./:@%+=,-]+)*$/)?.[1];
}

function toolMetadata(call, session, directory) {
  const workdir = shellTools.has(call.tool) ? call.input?.workdir : undefined;
  const cwd = NodePath.resolve(directory, typeof workdir === "string" ? workdir : ".");
  const path = fileTools.has(call.tool) ? (call.input?.filePath ?? call.input?.path) : undefined;
  return {
    runtimeMode: "auto",
    cwd,
    workspacePaths: [directory],
    conversationId: call.sessionID,
    toolCall: {
      name: call.tool,
      kind: "opencode",
      toolCallId: call.id,
      locations: typeof path === "string" ? [{ path: NodePath.resolve(cwd, path) }] : [],
      args: {
        agent: call.agent,
        messageId: call.messageID,
        codeMode: call.codemode,
        modelProvider: session.model?.providerID,
        modelId: session.model?.id,
        executable: shellTools.has(call.tool) ? shellExecutable(call.input?.command) : undefined,
      },
    },
  };
}

function reviewResources(call, payload) {
  const command = call.input?.command;
  if (shellTools.has(call.tool) && typeof command === "string") {
    return [command];
  }
  return [call.tool, ...payload.toolCall.locations.map(({ path }) => path)];
}

function matchesNativeRequest(entry, event, directory) {
  if (
    !entry.approved ||
    entry.sessionID !== event.sessionID ||
    entry.sourceId !== event.source?.id ||
    entry.messageID !== event.source?.messageID
  )
    return false;
  if (event.action === "shell" && shellTools.has(entry.tool)) {
    return event.resources.length === 1 && event.resources[0] === entry.resources[0];
  }
  if (event.action === "edit" && ["edit", "write"].includes(entry.tool)) {
    const paths = entry.resources.slice(1);
    return (
      event.resources.length > 0 &&
      event.resources.every((path) => paths.includes(NodePath.resolve(directory, path)))
    );
  }
  return false;
}

function callOperator(payload, flags = []) {
  const operator =
    process.env.T3CODE_OPENCODE_JEV_OPERATOR ??
    NodePath.join(NodeOS.homedir(), "personal/programs/jev-guardian/bin/jev-operator");
  return new Promise((resolveReview, rejectReview) => {
    const process = NodeChildProcess.execFile(
      operator,
      ["--protocol", "t3-acp", ...flags],
      { timeout: 6_000, maxBuffer: 16_384 },
      (error, stdout) => {
        if (error) return rejectReview(error);
        try {
          resolveReview(JSON.parse(stdout));
        } catch (cause) {
          rejectReview(cause);
        }
      },
    );
    process.stdin.on("error", rejectReview);
    process.stdin.end(JSON.stringify(payload));
  });
}

async function reviewWithOperator(payload, call) {
  if (shellTools.has(call.tool)) {
    // The existing shell rules need the command locally. Dry run never sends it to Jev.
    const local = await callOperator(
      {
        ...payload,
        toolCall: { ...payload.toolCall, rawInput: { command: call.input?.command } },
      },
      ["--dry-run", "--no-log"],
    );
    if (local.source !== "fallback") return local;
  }
  return callOperator(payload);
}

async function getDecision(review, payload, call) {
  try {
    const decision = await review(payload, call);
    if (["allow", "ask", "deny"].includes(decision?.disposition)) return decision;
    return { disposition: "ask", reason: "Jev returned an invalid approval decision." };
  } catch (error) {
    const code = error instanceof Error ? (error.code ?? error.name) : "unknown error";
    return { disposition: "ask", reason: `Jev review failed: ${code}.` };
  }
}

/** Attach Jev to Auto sessions identified by the T3 review permission rule. */
export async function registerJevAuto(ctx, review = reviewWithOperator) {
  const decisions = new Map();
  await ctx.permission.hook("evaluate", (event) => {
    if (event.effect === "deny") return;
    if (event.action !== reviewAction) {
      if (event.effect !== "ask") return;
      const matching = [...decisions.values()].filter((entry) =>
        matchesNativeRequest(entry, event, ctx.location.directory),
      );
      if (matching.length === 1) event.effect = "allow";
      return;
    }
    const id = event.metadata?.jevCallId;
    if (typeof id !== "string") return;
    const entry = decisions.get(callKey(event.sessionID, id));
    if (!entry) return;
    // OpenCode attributes Code Mode permission events to the parent execute call.
    entry.sourceId = event.source?.id;
    event.effect = entry.disposition;
    if (typeof entry.reason === "string") event.message = entry.reason;
  });

  await ctx.tool.hook("execute.before", async (call) => {
    const session = await ctx.session.get({ sessionID: call.sessionID });
    if (
      !session.permissions?.some(
        ({ action, effect }) => action === reviewAction && effect === "ask",
      )
    )
      return;

    const key = callKey(call.sessionID, call.id);
    const payload = toolMetadata(call, session, ctx.location.directory);
    const decision = await getDecision(review, payload, call);
    const resources = reviewResources(call, payload);
    const entry = {
      ...decision,
      tool: call.tool,
      sessionID: call.sessionID,
      messageID: call.messageID,
      sourceId: call.id,
      resources,
      approved: false,
    };
    decisions.set(key, entry);
    try {
      await ctx.permission.assert({
        sessionID: call.sessionID,
        agent: call.agent,
        source: { type: "tool", messageID: call.messageID, id: call.id },
        action: reviewAction,
        resources,
        metadata: { jevCallId: call.id },
      });
      entry.approved = true;
    } catch (error) {
      decisions.delete(key);
      throw error;
    }
  });

  await ctx.tool.hook("execute.after", (call) => {
    decisions.delete(callKey(call.sessionID, call.id));
  });
}

export default { id: "t3-jev-auto", setup: (ctx) => registerJevAuto(ctx) };
