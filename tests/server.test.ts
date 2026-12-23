import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/mcp/server.js";
import { MockAuthkeyApi } from "../src/services/authkey.mock.js";
import { captureLogger } from "./helpers.js";

describe("MCP server (in-memory)", () => {
  let client: Client;
  let close: () => Promise<void>;

  beforeEach(async () => {
    const server = createMcpServer({ transport: "stdio", logger: captureLogger().logger, authkey: new MockAuthkeyApi() });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    close = async () => {
      await client.close();
      await server.close();
    };
  });

  afterEach(async () => {
    await close();
  });

  it("reports its identity as authkey-mcp 1.0.0", () => {
    expect(client.getServerVersion()).toMatchObject({ name: "authkey-mcp", version: "1.0.0" });
  });

  it("advertises get_server_status with schemas and read-only annotations", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "get_server_status");
    expect(tool).toBeDefined();
    expect(tool?.description).toMatch(/reachable/);
    expect(tool?.inputSchema.type).toBe("object");
    expect(tool?.outputSchema?.properties).toHaveProperty("status");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("returns structured output from get_server_status", async () => {
    const result = await client.callTool({ name: "get_server_status", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      server: "authkey-mcp",
      version: "1.0.0",
      status: "ok",
      transport: "stdio",
    });
    expect(Date.parse(String((result.structuredContent as { timestamp: string }).timestamp))).not.toBeNaN();
  });

  it("rejects calls to unknown tools", async () => {
    const outcome = await client
      .callTool({ name: "does_not_exist", arguments: {} })
      .then((r) => ({ isError: r.isError === true }), () => ({ isError: true }));
    expect(outcome.isError).toBe(true);
  });
});
