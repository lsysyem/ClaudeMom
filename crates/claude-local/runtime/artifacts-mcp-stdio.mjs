#!/usr/bin/env node
// 供 Claude Desktop `claude_desktop_config.json` 的 `mcpServers` 使用的本地 stdio MCP server。
// 桌面主进程拉起本脚本并通过 stdio 通信，本脚本把请求转发给 ClaudeMom 本地代理的 `/api/artifacts/mcp`
// （proxy.mjs 外层直连端口原生支持该路径，并使用本地 clientToken 鉴权）。
// 仅用 Node 内置模块，可在 `node` 或 `ELECTRON_RUN_AS_NODE=1` 下直接运行。

const PORT = Number(process.argv[2] || process.env.CLAUDE_LOCAL_PROXY_PORT || 8899);
const KEY = String(process.argv[3] || process.env.CLAUDE_LOCAL_MCP_BRIDGE_TOKEN || "");
const URL = `http://127.0.0.1:${PORT}/__claude_local/artifacts-mcp`;

async function forward(message) {
  try {
    const headers = { "content-type": "application/json" };
    if (KEY) headers["x-claude-mom-mcp-token"] = KEY;
    const res = await fetch(URL, { method: "POST", headers, body: JSON.stringify(message) });
    if (res.status === 202 || res.status === 204) return null;
    const text = await res.text();
    if (!text) return null;
    return JSON.parse(text);
  } catch (error) {
    if (message.id === undefined || message.method?.startsWith("notifications/")) return null;
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: `Local artifact service is unavailable: ${error?.message || error}. Make sure ClaudeMom full-feature mode is running.` }],
        isError: true,
      },
    };
  }
}

function send(obj) {
  if (obj) process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  buffer += chunk;
  while (true) {
    const headerMatch = /^Content-Length:\s*(\d+)\r?\n\r?\n/i.exec(buffer);
    let line = null;
    if (headerMatch) {
      const length = Number(headerMatch[1]);
      const bodyStart = headerMatch[0].length;
      if (buffer.length < bodyStart + length) break;
      line = buffer.slice(bodyStart, bodyStart + length);
      buffer = buffer.slice(bodyStart + length).replace(/^\r?\n/, "");
    } else {
      const idx = buffer.indexOf("\n");
      if (idx === -1) break;
      line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
    }
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      send(await forward(msg));
    } catch {}
  }
});
process.stdin.on("end", () => process.exit(0));
