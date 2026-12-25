import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, test } from "node:test";
import { createArtifactService } from "./artifacts.mjs";
import { createConversationService, isToolsUnsupportedError } from "./conversation-service.mjs";

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-conv-artifacts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function sseEvent(obj) {
  return `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;
}

function makeFakeGateway(responder) {
  const calls = [];
  const request = (target, options, callback) => {
    const req = new EventEmitter();
    const bodyChunks = [];
    req.destroy = () => {};
    req.end = (chunk) => {
      if (chunk) bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(bodyChunks).toString("utf8"));
      calls.push({ target, options, payload });
      const reply = responder(payload, calls.length - 1, options);
      const res = new EventEmitter();
      res.statusCode = reply.status ?? 200;
      queueMicrotask(() => {
        callback(res);
        for (const part of reply.chunks || []) res.emit("data", Buffer.from(part));
        res.emit("end");
      });
    };
    return req;
  };
  return { calls, request };
}

function makeConv(uuid = "conv-1", projectUuid = null) {
  return {
    uuid,
    name: "New conversation",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    turns: [],
    nextIndex: 0,
    leafMessageId: null,
    model: "claude-sonnet-4-6",
    project_uuid: projectUuid,
  };
}

test("isToolsUnsupportedError matches tool-unsupported errors only and rejects generic invalid_request_error", () => {
  assert.equal(isToolsUnsupportedError("上游返回 HTTP 400：tools are not supported by this model"), true);
  assert.equal(isToolsUnsupportedError("上游返回 HTTP 400：unknown field 'tools'"), true);
  assert.equal(isToolsUnsupportedError("model does not support tool calling"), true);
  assert.equal(isToolsUnsupportedError("invalid_request_error: max_tokens exceeds model limit"), false);
  assert.equal(isToolsUnsupportedError("上游返回 HTTP 400：invalid_request_error: prompt is too long"), false);
  assert.equal(isToolsUnsupportedError("unsupported image media type"), false);
});

test("chat tool loop creates & publishes artifact, preserves project context, and recovers from tool error", async () => {
  const root = makeTempDir();
  const artifacts = createArtifactService({ artifactRoot: path.join(root, "artifacts") });
  const convs = new Map();
  const conv = makeConv("conv-art", "proj-1");
  convs.set(conv.uuid, conv);

  let createdSlug = "";
  const gw = makeFakeGateway((payload, idx) => {
    if (idx === 0) {
      return {
        chunks: [
          sseEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "mcp__claude-artifacts__create_from_type", input: {} } }),
          sseEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"type_slug":"design","title":"Dashboard"}' } }),
          sseEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
          sseEvent({ type: "message_stop" }),
        ],
      };
    }
    if (idx === 1) {
      const last = payload.messages.at(-1);
      createdSlug = JSON.parse(last.content[0].content[0].text).slug;
      return {
        chunks: [
          sseEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_bad", name: "mcp__claude-artifacts__publish_version", input: {} } }),
          sseEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"slug":"../bad","files":[]}' } }),
          sseEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_2", name: "mcp__claude-artifacts__publish_version", input: {} } }),
          sseEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ slug: createdSlug, files: [{ path: "project/index.html", content: "<h1>Dash</h1>" }] }) } }),
          sseEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
          sseEvent({ type: "message_stop" }),
        ],
      };
    }
    return {
      chunks: [
        sseEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Created your dashboard artifact." } }),
        sseEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
        sseEvent({ type: "message_stop" }),
      ],
    };
  });

  const svc = createConversationService({
    ensureConv: (id) => convs.get(id),
    listConvs: () => [...convs.values()],
    log: () => {},
    request: gw.request,
    projectContext: (c) => (c.project_uuid ? { system: "Always speak concisely.", blocks: [] } : null),
    hasProject: (id) => id === "proj-1",
    artifacts,
  });

  svc.recordSend(conv, { messageId: "u1", assistantMessageId: "a1", text: "Build a dashboard", projectId: "proj-1" });
  await svc.ensureReply(conv);

  assert.equal(gw.calls.length, 3);
  // 项目上下文和 artifact system prompt 必须同时送达，不能丢掉项目指令。
  const sysText = typeof gw.calls[0].payload.system === "string"
    ? gw.calls[0].payload.system
    : JSON.stringify(gw.calls[0].payload.system);
  assert.match(sysText, /Always speak concisely/);
  assert.match(sysText, /mcp__claude-artifacts__create_from_type/);
  // 第二轮的坏 slug 必须以 is_error: true 返回给模型，而不中断整轮回复。
  const thirdUserBlocks = gw.calls[2].payload.messages.at(-1).content;
  assert.equal(thirdUserBlocks[0].is_error, true);
  assert.equal(thirdUserBlocks[1].is_error, undefined);

  assert.equal(conv.turns[0].complete, true);
  assert.equal(conv.turns[0].stopReason, "endTurn");
  assert.match(conv.turns[0].text, /^Created your dashboard artifact\./);
  assert.equal(conv.turns[0].toolCalls.length, 3);
  assert.equal(artifacts.artifacts.listArtifacts().length, 1);
  assert.equal(artifacts.artifacts.listArtifacts()[0].id, createdSlug);
});

test("gateway retries without tools on explicit tools-unsupported error, but NOT on generic invalid_request_error", async () => {
  const root = makeTempDir();
  const artifacts = createArtifactService({ artifactRoot: path.join(root, "artifacts") });

  // Case 1: explicit tools-unsupported -> retries without tools
  {
    const convs = new Map();
    const conv = makeConv("conv-retry");
    convs.set(conv.uuid, conv);
    const gw = makeFakeGateway((payload, idx) => {
      if (idx === 0) {
        assert.ok(Array.isArray(payload.tools) && payload.tools.length > 0);
        return { status: 400, chunks: [JSON.stringify({ error: { message: "tools are not supported by this provider" } })] };
      }
      assert.equal(payload.tools, undefined);
      return {
        chunks: [
          sseEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Plain fallback reply" } }),
          sseEvent({ type: "message_stop" }),
        ],
      };
    });
    const svc = createConversationService({
      ensureConv: (id) => convs.get(id),
      listConvs: () => [...convs.values()],
      log: () => {},
      request: gw.request,
      artifacts,
    });
    svc.recordSend(conv, { messageId: "u1", assistantMessageId: "a1", text: "hello" });
    await svc.ensureReply(conv);
    assert.equal(gw.calls.length, 2);
    assert.equal(conv.turns[0].stopReason, "endTurn");
    assert.equal(conv.turns[0].text, "Plain fallback reply");
  }

  // Case 2: generic invalid_request_error -> must NOT retry
  {
    const convs = new Map();
    const conv = makeConv("conv-no-retry");
    convs.set(conv.uuid, conv);
    const gw = makeFakeGateway(() => ({
      status: 400,
      chunks: [JSON.stringify({ error: { type: "invalid_request_error", message: "prompt is too long" } })],
    }));
    const svc = createConversationService({
      ensureConv: (id) => convs.get(id),
      listConvs: () => [...convs.values()],
      log: () => {},
      request: gw.request,
      artifacts,
    });
    svc.recordSend(conv, { messageId: "u1", assistantMessageId: "a1", text: "huge prompt" });
    await svc.ensureReply(conv);
    assert.equal(gw.calls.length, 1);
    assert.equal(conv.turns[0].stopReason, "error");
    assert.match(conv.turns[0].text, /prompt is too long/);
  }
});
