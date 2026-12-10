import assert from 'node:assert/strict'
import { Agent, request } from 'node:http'
import { test } from 'vitest'
import { hostServers as claudeServers } from '../src/host/harness/claude/index.ts'
import { hostServers as codexServers } from '../src/host/harness/codex/index.ts'
import { McpEndpoint } from '../src/host/harness/mcp.ts'
import type { HostToolResult } from '../src/host/harness/types.ts'
import { checkHostTools, hostTools, selectServers, type HostToolSource } from '../src/host/host-tools.ts'

/** A session whose scope has `notes_add` and `notes_list`, and records what runs. */
function source(calls: unknown[] = []): HostToolSource {
  const definitions = {
    notes_add: { name: 'notes_add', description: 'Add a note.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    notes_list: { name: 'notes_list', description: 'List notes.', parameters: { type: 'object', properties: {} } },
  }
  return {
    definition: (name) => definitions[name as keyof typeof definitions],
    execute: async (name, args): Promise<HostToolResult> => {
      calls.push([name, args])
      if (name === 'notes_list') throw new Error('the registry failed')
      return { isError: false, text: `added ${(args as { text: string }).text}` }
    },
  }
}

/** An agent of its own never takes the proxy that NODE_USE_ENV_PROXY gives the global one. */
const direct = new Agent()

/** One HTTP request straight to the loopback endpoint. */
function send(url: string, method: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method, headers, agent: direct }, (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => (text += chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text }))
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}

/** One MCP request as a client sends it over streamable HTTP. */
async function rpc(url: string, headers: Record<string, string>, method: string, params: unknown = {}) {
  const response = await send(
    url,
    'POST',
    { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  )
  return { status: response.status, body: response.status === 200 ? (JSON.parse(response.text) as { result?: any; error?: any }) : undefined }
}

test('only listed tools the session really has are offered, under the configured server names', () => {
  const logged: string[] = []
  const servers = selectServers({ notes: ['notes_add', 'missing', 'notes_add'], empty: ['missing'], more: ['notes_list'] }, source(), (line) =>
    logged.push(line),
  )
  assert.deepEqual(
    servers.map((server) => [server.name, server.tools.map((tool) => tool.name)]),
    [
      ['notes', ['notes_add']],
      ['more', ['notes_list']],
    ],
  )
  assert.deepEqual(servers[0]!.tools[0]!.inputSchema, { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] })
  assert.equal(logged.length, 2)
  assert.match(logged[0]!, /"missing" \(server "notes"\)/)
})

test('nothing configured, or nothing the session has, leaves the port absent', () => {
  const endpoint = new McpEndpoint()
  const log = () => {}
  assert.equal(hostTools({ groups: undefined, source: source(), endpoint, log }), undefined)
  assert.equal(hostTools({ groups: {}, source: source(), endpoint, log }), undefined)
  assert.equal(hostTools({ groups: { notes: ['missing'] }, source: source(), endpoint, log }), undefined)
})

test('a call runs only an offered tool, and a failure comes back as an error result', async () => {
  const calls: unknown[] = []
  const tools = hostTools({ groups: { notes: ['notes_add', 'notes_list'] }, source: source(calls), endpoint: new McpEndpoint(), log: () => {} })!
  const signal = new AbortController().signal
  assert.deepEqual(await tools.call('notes', 'notes_add', { text: 'hi' }, signal), { isError: false, text: 'added hi' })
  assert.deepEqual(await tools.call('notes', 'notes_list', {}, signal), { isError: true, text: 'the registry failed' })
  assert.equal((await tools.call('notes', 'bash', {}, signal)).isError, true)
  assert.equal((await tools.call('other', 'notes_add', {}, signal)).isError, true)
  assert.deepEqual(calls, [
    ['notes_add', { text: 'hi' }],
    ['notes_list', {}],
  ])
})

test('server and harness names the harnesses cannot carry are refused when the plugin loads', () => {
  const harnesses = ['claude-code', 'codex', 'antigravity']
  checkHostTools({}, harnesses)
  checkHostTools({ codex: { 'my-notes': ['notes_add'] } }, harnesses)
  assert.throws(() => checkHostTools({ cursor: { notes: [] } }, harnesses), /"cursor", which is not a harness/)
  assert.throws(() => checkHostTools({ codex: { 'has space': [] } }, harnesses), /server name "has space"/)
  assert.throws(() => checkHostTools({ codex: { a__b: [] } }, harnesses), /server name "a__b"/)
  assert.throws(() => checkHostTools({ codex: { notes: ['notes_*'] } }, harnesses), /"notes_\*", which is not a tool name/)
})

test('the endpoint answers MCP over loopback HTTP, and only with the session secret', async () => {
  const endpoint = new McpEndpoint()
  const calls: unknown[] = []
  const tools = hostTools({ groups: { notes: ['notes_add'] }, source: source(calls), endpoint, log: () => {} })!
  try {
    const http = await tools.http()
    const url = http.url('notes')
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/notes$/)
    assert.equal(await tools.http(), http, 'one registration per session')

    const init = await rpc(url, http.headers, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    assert.equal(init.body?.result.serverInfo.name, 'notes')
    const listed = await rpc(url, http.headers, 'tools/list')
    assert.deepEqual(
      listed.body?.result.tools.map((tool: { name: string }) => tool.name),
      ['notes_add'],
    )
    assert.deepEqual(listed.body?.result.tools[0].inputSchema.required, ['text'])
    const called = await rpc(url, http.headers, 'tools/call', { name: 'notes_add', arguments: { text: 'over http' } })
    assert.deepEqual(called.body?.result, { content: [{ type: 'text', text: 'added over http' }], isError: false })
    assert.deepEqual(calls, [['notes_add', { text: 'over http' }]])

    assert.equal((await rpc(url, {}, 'tools/list')).status, 401)
    assert.equal((await rpc(url, { Authorization: 'Bearer wrong' }, 'tools/list')).status, 401)
    assert.equal((await rpc(url.replace(/\/[0-9a-f]{32}\//, `/${'0'.repeat(32)}/`), http.headers, 'tools/list')).status, 404)
    assert.equal((await rpc(url.replace(/notes$/, 'other'), http.headers, 'tools/list')).status, 404)
    assert.equal((await send(url, 'GET', http.headers)).status, 405)

    tools.close()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal((await rpc(url, http.headers, 'tools/list')).status, 404, 'a closed session is no longer served')
    await assert.rejects(tools.http(), /closed/)
  } finally {
    await endpoint.close()
  }
})

test('Claude Code gets one in-process server per group and is told not to ask about its tools', () => {
  assert.deepEqual(claudeServers(undefined), {})
  const tools = hostTools({ groups: { notes: ['notes_add'], more: ['notes_list'] }, source: source(), endpoint: new McpEndpoint(), log: () => {} })!
  const options = claudeServers(tools)
  assert.deepEqual(Object.keys(options.mcpServers!), ['notes', 'more'])
  assert.equal((options.mcpServers!.notes as { type: string }).type, 'sdk')
  assert.deepEqual(options.allowedTools, ['mcp__notes__notes_add', 'mcp__more__notes_list'])
  assert.notEqual((claudeServers(tools).mcpServers!.notes as { instance: unknown }).instance, (options.mcpServers!.notes as { instance: unknown }).instance)
})

test('Codex gets each group as a thread-scoped server it never asks about', () => {
  const http = { url: (name: string) => `http://127.0.0.1:1/x/${name}`, headers: { Authorization: 'Bearer s' } }
  assert.deepEqual(codexServers([{ name: 'notes', tools: [] }], http), {
    'mcp_servers.notes': { url: 'http://127.0.0.1:1/x/notes', http_headers: { Authorization: 'Bearer s' }, default_tools_approval_mode: 'approve' },
  })
})

test('Antigravity runs a host tool without its own card, and still asks about everything else', async () => {
  const { allowOnce, hostToolNames } = await import('../src/host/harness/antigravity/permission.ts')
  const tools = hostTools({ groups: { notes: ['notes_add'] }, source: source(), endpoint: new McpEndpoint(), log: () => {} })!
  assert.deepEqual([...hostToolNames(tools)], ['mcp_notes_notes_add'])
  assert.deepEqual([...hostToolNames(undefined)], [])
  const request = (kinds: string[]) =>
    ({ sessionId: 's', toolCall: { toolCallId: 'call_1' }, options: kinds.map((kind, index) => ({ optionId: `o${index}`, name: kind, kind })) }) as never
  assert.deepEqual(allowOnce(request(['reject_once', 'allow_once', 'allow_always'])), { outcome: { outcome: 'selected', optionId: 'o1' } })
  assert.equal(allowOnce(request(['allow_always', 'reject_once'])), undefined, 'without an allow-once option the user decides')
  assert.equal(allowOnce(request(['allow_once', 'allow_once'])), undefined, 'several are answers to pick from, not one approval')
})
