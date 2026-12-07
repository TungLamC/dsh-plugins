/**
 * Host tools as MCP servers: an in-process server object per group, and one
 * loopback HTTP endpoint for harnesses that take a server by URL.
 *
 * The endpoint listens on 127.0.0.1 only. Each native session gets its own
 * unguessable path and bearer secret; a request without both is refused before
 * anything is parsed, because other local programs do probe new loopback ports.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
/** A server that lists and runs exactly the group's tools. One instance serves one connection. */
export function mcpServer(server, call) {
    const mcp = new McpServer({ name: server.name, version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: server.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: { ...tool.inputSchema, type: 'object' },
        })),
    }));
    mcp.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        const result = await call(server.name, request.params.name, request.params.arguments ?? {}, extra.signal);
        return { content: [{ type: 'text', text: result.text }], isError: result.isError };
    });
    return mcp;
}
export class McpEndpoint {
    listening;
    routes = new Map();
    /** Serve `servers` until the returned `release` runs. Starts the listener on first use. */
    async register(servers, call) {
        const { port } = await this.listen();
        const id = randomBytes(16).toString('hex');
        const secret = randomBytes(32).toString('hex');
        this.routes.set(id, { secret: Buffer.from(secret), servers: new Map(servers.map((server) => [server.name, server])), call });
        return {
            url: (name) => `http://127.0.0.1:${port}/${id}/${encodeURIComponent(name)}`,
            headers: { Authorization: `Bearer ${secret}` },
            release: () => void this.routes.delete(id),
        };
    }
    async close() {
        this.routes.clear();
        const listening = this.listening;
        this.listening = undefined;
        if (!listening)
            return;
        const { server } = await listening.catch(() => ({ server: undefined }));
        if (!server)
            return;
        server.closeAllConnections();
        await new Promise((resolve) => server.close(() => resolve()));
    }
    listen() {
        this.listening ??= new Promise((resolve, reject) => {
            const server = createServer((request, response) => {
                this.handle(request, response).catch(() => {
                    if (!response.headersSent)
                        response.writeHead(500);
                    response.end();
                });
            });
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
        });
        return this.listening;
    }
    async handle(request, response) {
        const [, id = '', name = ''] = (request.url ?? '').split('?')[0].split('/');
        const route = this.routes.get(id);
        const offered = Buffer.from(/^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '');
        if (!route || offered.length !== route.secret.length || !timingSafeEqual(offered, route.secret)) {
            response.writeHead(route ? 401 : 404).end();
            return;
        }
        const server = route.servers.get(decodeURIComponent(name));
        if (!server) {
            response.writeHead(404).end();
            return;
        }
        if (request.method !== 'POST') {
            // No server-initiated stream and no sessions: every request is answered on its own.
            response.writeHead(405, { allow: 'POST' }).end();
            return;
        }
        const mcp = mcpServer(server, route.call);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        response.on('close', () => {
            void transport.close();
            void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(request, response);
    }
}
