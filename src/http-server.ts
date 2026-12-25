import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SERVER_INSTRUCTIONS, SERVER_NAME, SERVER_VERSION, buildTools, executeTool, type ToolContext } from './registry';

/**
 * HTTP entrypoint — stateless MCP Streamable HTTP server.
 *
 * Endpoints:
 *   POST /mcp    — MCP Streamable HTTP (one JSON response per POST)
 *   GET  /health — liveness + tool count
 *
 * Config (env):
 *   ONSHAPE_MCP_HOST  (default 127.0.0.1) — set 0.0.0.0 to bind all interfaces
 *   ONSHAPE_MCP_PORT  (default 8471)
 *   ONSHAPE_MCP_TOKEN (optional) — if set, require Authorization: Bearer <token>
 */

const HOST = process.env.ONSHAPE_MCP_HOST ?? '127.0.0.1';
const PORT = Number(process.env.ONSHAPE_MCP_PORT ?? '8471');
const TOKEN = process.env.ONSHAPE_MCP_TOKEN;

const ctx: ToolContext = buildTools();

/** Build a fresh MCP Server for one request (stateless mode). */
function makeServer(): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ctx.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    return await executeTool(ctx, req.params.name, (req.params.arguments ?? {}) as Record<string, any>);
  });
  return server;
}

function handleMcpPost(req: http.IncomingMessage, res: http.ServerResponse, body: unknown): void {
  const server = makeServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  server
    .connect(transport)
    .then(() => transport.handleRequest(req, res, body))
    .catch((error: unknown) => {
      console.error('[mcp] request could not be handled:', error instanceof Error ? error.message : error);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    })
    .finally(() => {
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
    });
}

const httpServer = http.createServer((req, res) => {
  const url = req.url ?? '/';
  if (TOKEN && req.method !== 'GET') {
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
  }
  if (req.method === 'POST' && url === '/mcp') {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        return;
      }
      handleMcpPost(req, res, body);
    });
    req.on('error', () => res.destroy());
  } else if (req.method === 'GET' && url === '/health') {
    const body = {
      ok: true,
      server: SERVER_NAME,
      version: SERVER_VERSION,
      transport: 'http-streamable',
      tools: ctx.tools.length,
      toolNames: ctx.tools.map(t => t.name),
      auth: TOKEN ? 'bearer' : 'none',
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body, null, 2));
  } else if (url === '/mcp' && (req.method === 'GET' || req.method === 'DELETE')) {
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
    res.end(JSON.stringify({ error: 'MCP Streamable HTTP endpoint is stateless: use POST /mcp.' }));
  } else {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found. POST /mcp (MCP), GET /health.' }));
  }
});

httpServer.listen(PORT, HOST, () => {
  console.log(`[${SERVER_NAME}] MCP Streamable HTTP listening on http://${HOST}:${PORT}/mcp (token: ${TOKEN ? 'bearer' : 'none'})`);
  console.log(`[${SERVER_NAME}] ${ctx.tools.length} tools registered`);
});

const shutdown = (signal: string): void => {
  console.log(`[${SERVER_NAME}] ${signal} received, shutting down`);
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
