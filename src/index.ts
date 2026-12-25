/**
 * Main application entry point for MCP Node-RED Server
 */

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import dotenv from 'dotenv';

// Load environment variables silently - suppress all dotenv output
const originalConsoleLog = console.log;
console.log = () => {}; // Temporarily suppress console.log
dotenv.config();
console.log = originalConsoleLog; // Restore console.log
import { ExpressApp } from './server/express-app.js';
import { McpNodeRedServer } from './server/mcp-server.js';
import { NodeRedEventListener } from './services/nodered-event-listener.js';
import { describeErrorForLog } from './utils/safe-log.js';

// Configuration from environment variables
const transport = process.env.MCP_TRANSPORT || 'stdio';
const httpEnabled = process.env.HTTP_ENABLED === 'true' || transport === 'http';

// No logging function needed

async function main(): Promise<void> {
  try {
    // Create MCP server instance
    const mcpServer = new McpNodeRedServer();

    // Start MCP server
    await mcpServer.start();

    if (transport === 'stdio' || transport === 'both') {
      // Setup stdio transport; the client picks the protocol version
      serveStdio(() => mcpServer.createServer(), {
        onerror: error => console.error(`stdio error: ${describeErrorForLog(error)}`),
      });

      // Over HTTP, the Express app listens to Node-RED.
      const { events } = mcpServer;
      if (events && !httpEnabled && transport === 'stdio') {
        const listener = new NodeRedEventListener(
          mcpServer.getSSEHandler(),
          mcpServer.getNodeRedClient(),
          undefined,
          (topic, data) => events.handle(topic, data)
        );
        listener.startEventMonitoring();
        // The open connection would keep the process alive after the client left.
        process.stdin.once('close', () => listener.stopEventMonitoring());
      }
    }

    if (httpEnabled || transport === 'http' || transport === 'both') {
      // Create and start Express app
      const expressApp = new ExpressApp(mcpServer);
      await expressApp.start();

      // Start system monitoring for SSE
      expressApp.startSystemMonitoring();
    }
  } catch (error) {
    console.error('Server startup error:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

// Handle uncaught exceptions and rejections
process.on('uncaughtException', error => {
  console.error('Uncaught exception:', error.message, error.stack);
  process.exit(1);
});

process.on('unhandledRejection', reason => {
  console.error(`Unhandled rejection: ${describeErrorForLog(reason)}`);
  process.exit(1);
});

// Start the application
main().catch(() => {
  process.exit(1);
});
