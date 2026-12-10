/**
 * Arm A's MCP server entry, run by a coordinator child as `tsx bench/src/harness/mcp-server-main.ts`
 * (`mcpConfigJson`). All the wiring and every check live in mcp-server.ts.
 */
import { main } from "./mcp-server";

main().catch((error: unknown) => {
  process.stderr.write(`sibyl-bench: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
