/** MCP limits server and tool names to these characters; Claude Code joins them as `mcp__<server>__<tool>`. */
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** A server name the harnesses cannot carry is a configuration error, reported when the plugin loads. */
export function checkHostTools(config, harnesses) {
    for (const [harness, groups] of Object.entries(config)) {
        if (!harnesses.includes(harness))
            throw new Error(`native-harness: hostTools names "${harness}", which is not a harness (${harnesses.join(', ')})`);
        for (const [server, names] of Object.entries(groups)) {
            if (!NAME.test(server) || server.includes('__'))
                throw new Error(`native-harness: hostTools.${harness} has the server name "${server}"; use letters, digits, "-" and single "_"`);
            for (const name of names)
                if (!NAME.test(name))
                    throw new Error(`native-harness: hostTools.${harness}.${server} lists "${name}", which is not a tool name`);
        }
    }
}
/** The configured groups, reduced to the tools this session's scope really has. */
export function selectServers(groups, source, log) {
    const servers = [];
    for (const [name, wanted] of Object.entries(groups)) {
        const tools = [];
        for (const toolName of new Set(wanted)) {
            const definition = source.definition(toolName);
            if (!definition) {
                log(`host tool "${toolName}" (server "${name}") is not in this session's tools and is not offered`);
                continue;
            }
            tools.push({ name: definition.name, description: definition.description, inputSchema: definition.parameters });
        }
        if (tools.length)
            servers.push({ name, tools });
    }
    return servers;
}
/**
 * The `tools` port of one native session, or undefined when nothing is to be offered.
 * The selection is made once, here; the port never changes afterwards.
 */
export function hostTools(deps) {
    if (!deps.groups || !Object.keys(deps.groups).length)
        return undefined;
    const servers = selectServers(deps.groups, deps.source, deps.log);
    if (!servers.length)
        return undefined;
    const offered = new Map(servers.map((server) => [server.name, new Set(server.tools.map((tool) => tool.name))]));
    const call = async (server, tool, args, signal) => {
        if (!offered.get(server)?.has(tool))
            return { isError: true, text: `Unknown tool ${tool} on server ${server}.` };
        try {
            return await deps.source.execute(tool, args, signal);
        }
        catch (error) {
            return { isError: true, text: error instanceof Error ? error.message : String(error) };
        }
    };
    let registration;
    let closed = false;
    return {
        servers,
        call,
        http: async () => {
            if (closed)
                throw new Error('The host tools of this session are closed');
            registration ??= deps.endpoint.register(servers, call);
            return registration;
        },
        close: () => {
            closed = true;
            void registration?.then((active) => active.release()).catch(() => { });
            registration = undefined;
        },
    };
}
