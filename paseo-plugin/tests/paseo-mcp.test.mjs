import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { PaseoMcpClient, registerPaseoMcp, nativePaseoServer } from "../dist/server/paseo-mcp.js";
import { stateDirectory } from "../dist/server/config.js";
import { readPaseoArguments } from "../dist/server/mcp.js";

test("native Paseo MCP stays entirely on the host", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-paseo-mcp-"));
  process.env.PASEO_CAGE_BRIDGE_HOME = root;
  const requests = [];
  const server = createServer(async (req, res) => {
    requests.push({ url: req.url, auth: req.headers.authorization });
    if (req.headers.authorization !== "Bearer fixture-secret") {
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
    let result;
    if (message.method === "initialize")
      result = {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "paseo-fixture", version: "1" },
      };
    else if (message.method === "tools/list")
      result = message.params?.cursor
        ? {
            tools: [
              {
                name: "get_agent_status",
                inputSchema: { type: "object", properties: { agentId: { type: "string" } } },
              },
            ],
          }
        : {
            tools: [{ name: "list_agents", inputSchema: { type: "object" } }],
            nextCursor: "next-page",
          };
    else if (message.method === "tools/call")
      result = {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              caller: "fixture-agent",
              name: message.params.name,
              args: message.params.arguments,
            }),
          },
        ],
        isError: message.params.name === "fixture_error",
      };
    else {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Unknown method" },
        }),
      );
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = {
    type: "http",
    url: `http://127.0.0.1:${server.address().port}/mcp/agents?callerAgentId=fixture-agent`,
    headers: { Authorization: "Bearer fixture-secret" },
  };
  const client = new PaseoMcpClient();
  let session;
  try {
    session = await registerPaseoMcp({
      paseo: endpoint,
      other: { type: "stdio", command: "never-executed" },
    });
    assert.deepEqual(session.unsupported, ["other"]);
    assert.ok(session.instructions.includes(session.key));
    assert.equal(session.instructions.includes("fixture-secret"), false);
    assert.equal(session.instructions.includes(endpoint.url), false);
    const path = join(stateDirectory(), "paseo-mcp", session.key + ".json");
    assert.equal(
      JSON.parse(await readFile(path, "utf8")).server.headers.Authorization,
      "Bearer fixture-secret",
    );
    const tools = await client.list(session.key);
    assert.deepEqual(
      tools.tools.map((tool) => tool.name),
      ["list_agents", "get_agent_status"],
    );
    const argumentsObject = { agentId: "fixture", text: '中文 "quotes"\n'.repeat(500) };
    const result = await client.call(session.key, "get_agent_status", argumentsObject);
    assert.deepEqual(JSON.parse(result.content[0].text).args, argumentsObject);
    assert.equal((await client.call(session.key, "fixture_error", {})).isError, true);
    assert.ok(requests.every((value) => value.auth === "Bearer fixture-secret"));
    assert.ok(requests.every((value) => value.url.includes("callerAgentId=fixture-agent")));
    await assert.rejects(client.list("../invalid"), /Invalid Paseo MCP session/);
    const key = session.key;
    await session.close();
    await assert.rejects(access(path));
    await assert.rejects(client.list(key));
    session = await registerPaseoMcp({ paseo: endpoint }, key);
    assert.equal(
      session.key,
      key,
      "resume preserves the session reference in saved system instructions",
    );
    assert.equal((await client.list(key)).tools.length, 2);
    const file = join(root, "arguments.json");
    await writeFile(file, JSON.stringify(argumentsObject));
    assert.deepEqual(await readPaseoArguments({ argsFile: file }), argumentsObject);
    await assert.rejects(readPaseoArguments({ argsFile: file, arguments: {} }), /not both/);
    await assert.rejects(readPaseoArguments({ arguments: [] }), /JSON object/);
    assert.equal(nativePaseoServer({ paseo: { type: "stdio", command: "never" } }), undefined);
    assert.equal(
      nativePaseoServer({ paseo: { type: "http", url: "http://localhost/custom" } }),
      undefined,
    );
    const absent = await registerPaseoMcp({});
    assert.equal(absent.key, undefined);
    await absent.close();
  } finally {
    await session?.close();
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
