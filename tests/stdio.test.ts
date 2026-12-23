import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

describe("STDIO server (spawned process)", () => {
  it("starts, lists tools and answers a call", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/index.ts", "--transport=stdio"],
      // Force mock mode so this test can never send a real message.
      env: { ...process.env, LOG_LEVEL: "error", AUTHKEY_MODE: "mock" } as Record<string, string>,
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test-client", version: "0.0.0" });
    await client.connect(transport);
    try {
      expect(client.getServerVersion()?.name).toBe("authkey-mcp");
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("get_server_status");
      const result = await client.callTool({ name: "get_server_status", arguments: {} });
      expect(result.structuredContent).toMatchObject({ status: "ok", transport: "stdio" });
    } finally {
      await client.close();
    }
  }, 30_000);
});
