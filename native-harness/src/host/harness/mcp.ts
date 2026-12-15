/**
 * Host tools as MCP servers: an in-process server object per group, and one
 * loopback HTTP endpoint for harnesses that take a server by URL.
 *
 * The endpoint listens on 127.0.0.1 only. Each native session gets its own
 * unguessable path and bearer secret; a request without both is refused before
 * anything is parsed, because other local programs do probe new loopback ports.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { HostToolCall, HostToolServer, HostToolsHttp } from './types.ts'

/** A server that lists and runs exactly the group's tools. One instance serves one connection. */
export function mcpServer(server: HostToolServer, call: HostToolCall): McpServer {
  const mcp = new McpServer({ name: server.name, version: '1.0.0' }, { capabilities: { tools: {} } })
  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: server.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { ...tool.inputSchema, type: 'object' as const },
    })),
  }))
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const result = await call(server.name, request.params.name, request.params.arguments ?? {}, extra.signal)
    return { content: [{ type: 'text' as const, text: result.text }], isError: result.isError }
  })
  return mcp
}

interface Route {
  secret: Buffer
  servers: Map<string, HostToolServer>
  call: HostToolCall
}

export class McpEndpoint {
  private listening?: Promise<{ server: Server; port: number }>
  private readonly routes = new Map<string, Route>()

  /** Serve `servers` until the returned `release` runs. Starts the listener on first use. */
  async register(servers: readonly HostToolServer[], call: HostToolCall): Promise<HostToolsHttp & { release(): void }> {
    const { port } = await this.listen()
    const id = randomBytes(16).toString('hex')
    const secret = randomBytes(32).toString('hex')
    this.routes.set(id, { secret: Buffer.from(secret), servers: new Map(servers.map((server) => [server.name, server])), call })
    return {
      url: (name) => `http://127.0.0.1:${port}/${id}/${encodeURIComponent(name)}`,
      headers: { Authorization: `Bearer ${secret}` },
      release: () => void this.routes.delete(id),
    }
  }

  async close(): Promise<void> {
    this.routes.clear()
    const listening = this.listening
    this.listening = undefined
    if (!listening) return
    const { server } = await listening.catch(() => ({ server: undefined }))
    if (!server) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private listen(): Promise<{ server: Server; port: number }> {
    this.listening ??= new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        this.handle(request, response).catch(() => {
          if (!response.headersSent) response.writeHead(500)
          response.end()
        })
      })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }))
    })
    return this.listening
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const [, id = '', name = ''] = (request.url ?? '').split('?')[0]!.split('/')
    const route = this.routes.get(id)
    const offered = Buffer.from(/^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '')
    if (!route || offered.length !== route.secret.length || !timingSafeEqual(offered, route.secret)) {
      response.writeHead(route ? 401 : 404).end()
      return
    }
    const server = route.servers.get(decodeURIComponent(name))
    if (!server) {
      response.writeHead(404).end()
      return
    }
    if (request.method !== 'POST') {
      // No server-initiated stream and no sessions: every request is answered on its own.
      response.writeHead(405, { allow: 'POST' }).end()
      return
    }
    const mcp = mcpServer(server, route.call)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    response.on('close', () => {
      void transport.close()
      void mcp.close()
    })
    await mcp.connect(transport)
    await transport.handleRequest(request, response)
  }
}
