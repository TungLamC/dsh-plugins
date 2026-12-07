/**
 * Which host tools a native session may call, and how a call reaches them.
 *
 * The profile lists tool names per harness, grouped under the MCP server name
 * the model will see. A listed tool is offered only when the session's own tool
 * scope has it, so a plugin that offers a tool to some sessions keeps deciding
 * who gets it. Nothing here knows any particular tool.
 */
import type { McpEndpoint } from './harness/mcp.ts'
import type { HostToolResult, HostToolServer, HostTools } from './harness/types.ts'

/** MCP server name -> names of host tools, as written in the profile. */
export type HostToolGroups = Record<string, string[]>

export interface HostToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** The session's side of dsh's tool registry. */
export interface HostToolSource {
  /** The tool as this session's scope resolves it, or undefined when the scope has none of that name. */
  definition(name: string): HostToolDefinition | undefined
  /** Run one call through dsh's whole tool pipeline, as this session. */
  execute(name: string, args: unknown, signal: AbortSignal): Promise<HostToolResult>
}

/** MCP limits server and tool names to these characters; Claude Code joins them as `mcp__<server>__<tool>`. */
const NAME = /^[A-Za-z0-9_-]{1,64}$/

/** A server name the harnesses cannot carry is a configuration error, reported when the plugin loads. */
export function checkHostTools(config: Record<string, HostToolGroups>, harnesses: readonly string[]): void {
  for (const [harness, groups] of Object.entries(config)) {
    if (!harnesses.includes(harness))
      throw new Error(`native-harness: hostTools names "${harness}", which is not a harness (${harnesses.join(', ')})`)
    for (const [server, names] of Object.entries(groups)) {
      if (!NAME.test(server) || server.includes('__'))
        throw new Error(`native-harness: hostTools.${harness} has the server name "${server}"; use letters, digits, "-" and single "_"`)
      for (const name of names)
        if (!NAME.test(name)) throw new Error(`native-harness: hostTools.${harness}.${server} lists "${name}", which is not a tool name`)
    }
  }
}

/** The configured groups, reduced to the tools this session's scope really has. */
export function selectServers(groups: HostToolGroups, source: HostToolSource, log: (message: string) => void): HostToolServer[] {
  const servers: HostToolServer[] = []
  for (const [name, wanted] of Object.entries(groups)) {
    const tools = []
    for (const toolName of new Set(wanted)) {
      const definition = source.definition(toolName)
      if (!definition) {
        log(`host tool "${toolName}" (server "${name}") is not in this session's tools and is not offered`)
        continue
      }
      tools.push({ name: definition.name, description: definition.description, inputSchema: definition.parameters })
    }
    if (tools.length) servers.push({ name, tools })
  }
  return servers
}

/**
 * The `tools` port of one native session, or undefined when nothing is to be offered.
 * The selection is made once, here; the port never changes afterwards.
 */
export function hostTools(deps: {
  groups: HostToolGroups | undefined
  source: HostToolSource
  endpoint: McpEndpoint
  log: (message: string) => void
}): HostTools | undefined {
  if (!deps.groups || !Object.keys(deps.groups).length) return undefined
  const servers = selectServers(deps.groups, deps.source, deps.log)
  if (!servers.length) return undefined
  const offered = new Map(servers.map((server) => [server.name, new Set(server.tools.map((tool) => tool.name))]))
  const call = async (server: string, tool: string, args: unknown, signal: AbortSignal): Promise<HostToolResult> => {
    if (!offered.get(server)?.has(tool)) return { isError: true, text: `Unknown tool ${tool} on server ${server}.` }
    try {
      return await deps.source.execute(tool, args, signal)
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : String(error) }
    }
  }
  let registration: ReturnType<McpEndpoint['register']> | undefined
  let closed = false
  return {
    servers,
    call,
    http: async () => {
      if (closed) throw new Error('The host tools of this session are closed')
      registration ??= deps.endpoint.register(servers, call)
      return registration
    },
    close: () => {
      closed = true
      void registration?.then((active) => active.release()).catch(() => {})
      registration = undefined
    },
  }
}
