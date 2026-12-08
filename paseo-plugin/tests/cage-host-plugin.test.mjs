// Opt-in: invokes only Cage's host-plugin API. Never starts a VM process or an agent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerPaseoMcp } from "../dist/server/paseo-mcp.js";
import { callCagePlugin, callCagePluginResult } from "../dist/server/cage-plugin-client.js";

test(
  "Cage host plugin provides native MCP discovery/calls and retains Paseo CLI",
  { skip: process.env.PASEO_CAGE_HOST_TEST !== "1", timeout: 60000 },
  async () => {
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer test-only") {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks));
      if (!("id" in message)) {
        res.writeHead(202);
        res.end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "test-native-endpoint", version: "1" },
            }
          : message.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "fixture_readonly",
                    description: "Read-only fixture",
                    inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  },
                ],
              }
            : { content: [{ type: "text", text: message.params.arguments.text }], isError: false };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const session = await registerPaseoMcp({
      paseo: {
        type: "http",
        url: `http://127.0.0.1:${server.address().port}/mcp/agents?callerAgentId=test-only`,
        headers: { Authorization: "Bearer test-only" },
      },
    });
    try {
      const listed = await callCagePlugin("paseo_mcp_tools", { session: session.key });
      assert.equal(listed.tools[0].name, "fixture_readonly");
      assert.deepEqual(listed.tools[0].inputSchema.properties.text, { type: "string" });
      const result = await callCagePluginResult("paseo_mcp_call", {
        session: session.key,
        tool: "fixture_readonly",
        arguments: { text: "host-plugin-mcp-ok" },
      });
      assert.equal(result.content[0].text, "host-plugin-mcp-ok");
      const status = await callCagePlugin("paseo_cli", { args: ["daemon", "status", "--json"] });
      assert.equal(status.connectedDaemon, "reachable");
    } finally {
      await session.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
