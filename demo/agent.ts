/**
 * Thin MCP client used by the two demo agents.
 *
 * Each agent spawns its own copy of the server over stdio - exactly what a real
 * MCP host (Claude Code, Claude Desktop, Cursor) does - and the two processes
 * meet in the SQLite file. Nothing here reaches into the store directly, so the
 * demo exercises the same path a real client would take.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(here, "../src/server.js");

export const DB_PATH = process.env.MEMORY_DB ?? path.resolve(process.cwd(), "demo-memory.db");
/** Printed instead of DB_PATH: keeps demo output short and machine-independent. */
export const DB_LABEL = path.relative(process.cwd(), DB_PATH) || DB_PATH;

export interface DemoAgent {
  call<T = Record<string, unknown>>(tool: string, args?: Record<string, unknown>): Promise<T>;
  tools(): Promise<string[]>;
  close(): Promise<void>;
}

export async function connectAgent(agentId: string, sessionId?: string): Promise<DemoAgent> {
  const env: Record<string, string> = { AGENT_ID: agentId, MEMORY_DB: DB_PATH };
  if (sessionId) env.SESSION_ID = sessionId;
  if (process.env.PATH) env.PATH = process.env.PATH;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH],
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: `demo-${agentId}`, version: "0.1.0" });
  await client.connect(transport);

  return {
    async call<T>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await client.callTool({ name: tool, arguments: args });
      if (result.isError) throw new Error(`tool ${tool} failed: ${JSON.stringify(result.content)}`);
      const content = result.content as Array<{ type: string; text?: string }> | undefined;
      const first = content?.[0];
      if (!first || first.type !== "text" || !first.text) {
        throw new Error(`tool ${tool} returned no text content`);
      }
      return JSON.parse(first.text) as T;
    },
    async tools() {
      const listed = await client.listTools();
      return listed.tools.map((tool) => tool.name);
    },
    async close() {
      await client.close();
    },
  };
}

// ------------------------------------------------------------------ output

export const say = (line = ""): void => {
  process.stdout.write(`${line}\n`);
};

export const heading = (label: string): void => {
  say();
  say(`--- ${label} ${"-".repeat(Math.max(0, 62 - label.length))}`);
};

export const bullet = (line: string): void => say(`  . ${line}`);

export const pct = (value: number): string => `${(value * 100).toFixed(0)}%`;
