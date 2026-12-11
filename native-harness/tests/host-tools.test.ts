import assert from 'node:assert/strict'
import { Agent, request } from 'node:http'
import { test } from 'vitest'
import { ClaudeHarness, hostServers as claudeServers, rememberChoice } from '../src/host/harness/claude/index.ts'
import { CodexHarness, hostServers as codexServers, mcpApprovalOf } from '../src/host/harness/codex/index.ts'
import { McpEndpoint } from '../src/host/harness/mcp.ts'
import type { ApprovalDecision, ApprovalRequest, HostToolResult, Interactions } from '../src/host/harness/types.ts'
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

/** What Claude Code 2.1.328 suggests when it asks about an MCP tool in `default` or `acceptEdits`. */
const CLAUDE_SUGGESTIONS = [
  { type: 'addRules' as const, rules: [{ toolName: 'mcp__notes__notes_add' }], behavior: 'allow' as const, destination: 'localSettings' as const },
]

/** Interactions that record approvals and answer them with `decide`. */
function recording(decide: (request: ApprovalRequest) => ApprovalDecision) {
  const approvals: ApprovalRequest[] = []
  const interactions: Interactions = {
    approve: async (request) => {
      approvals.push(request)
      return decide(request)
    },
    ask: async () => ({ answers: [] }),
    reviewPlan: async () => 'approve',
  }
  return { approvals, interactions }
}

test('Claude Code gets one in-process server per group, and nothing approves its tools in advance', () => {
  assert.deepEqual(claudeServers(undefined), {})
  const tools = hostTools({ groups: { notes: ['notes_add'], more: ['notes_list'] }, source: source(), endpoint: new McpEndpoint(), log: () => {} })!
  const options = claudeServers(tools)
  assert.deepEqual(Object.keys(options), ['mcpServers'], 'no allowedTools')
  assert.deepEqual(Object.keys(options.mcpServers!), ['notes', 'more'])
  assert.equal((options.mcpServers!.notes as { type: string }).type, 'sdk')
  assert.notEqual((claudeServers(tools).mcpServers!.notes as { instance: unknown }).instance, (options.mcpServers!.notes as { instance: unknown }).instance)
})

test('an MCP tool Claude Code asks about offers its own "don\'t ask again"; other tools and plain asks do not', () => {
  const remember = rememberChoice('mcp__notes__notes_add', { suggestions: CLAUDE_SUGGESTIONS })!
  assert.equal(remember.choice.id, 'remember')
  assert.match(remember.choice.label, /don't ask again for mcp__notes__notes_add in this project/)
  assert.match(remember.choice.label, /在这个项目里不再询问 mcp__notes__notes_add/)
  assert.match(remember.choice.description!, /\.claude\/settings\.local\.json/)
  assert.equal(remember.updates, CLAUDE_SUGGESTIONS, 'the suggestions go back unchanged')
  assert.match(
    rememberChoice('mcp__notes__notes_add', { suggestions: [{ ...CLAUDE_SUGGESTIONS[0]!, destination: 'session' }] })!.choice.label,
    /in this session/,
  )
  // Plan mode asks without suggestions; a rule Claude Code says would grant too much is not offered.
  assert.equal(rememberChoice('mcp__notes__notes_add', {}), undefined)
  assert.equal(rememberChoice('mcp__notes__notes_add', { suggestions: CLAUDE_SUGGESTIONS, suppressAlwaysAllowRule: true }), undefined)
  // Built-in tools keep dsh's own allow / deny.
  assert.equal(rememberChoice('Bash', { suggestions: [{ ...CLAUDE_SUGGESTIONS[0]!, rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }] }] }), undefined)
})

test('Claude Code asks about a host tool through the approval card; "don\'t ask again" hands its rules back', async () => {
  const answers: ApprovalDecision[] = [{ kind: 'choice', id: 'remember' }, { kind: 'allow' }, { kind: 'deny' }]
  const { approvals, interactions } = recording(() => answers.shift()!)
  const harness = new ClaudeHarness({ command: 'claude', resolveVariable: async () => undefined })
  const session = (await harness.open(
    { dshSessionId: 'session-x', cwd: '/tmp', origin: { kind: 'new' }, settings: {} },
    { interactions, signal: new AbortController().signal, log: () => {} },
  )) as unknown as { permission(name: string, input: Record<string, unknown>, context: Record<string, unknown>): Promise<Record<string, unknown>> }
  const context = (id: string) => ({ signal: new AbortController().signal, toolUseID: id, suggestions: CLAUDE_SUGGESTIONS, mcpServer: { name: 'notes', source: 'sdk' } })
  assert.deepEqual(await session.permission('mcp__notes__notes_add', { text: 'a' }, context('t1')), {
    behavior: 'allow',
    updatedInput: { text: 'a' },
    updatedPermissions: CLAUDE_SUGGESTIONS,
    decisionClassification: 'user_permanent',
  })
  assert.deepEqual(await session.permission('mcp__notes__notes_add', { text: 'b' }, context('t2')), { behavior: 'allow', updatedInput: { text: 'b' } })
  assert.equal((await session.permission('mcp__notes__notes_add', { text: 'c' }, context('t3'))).behavior, 'deny')
  assert.deepEqual(approvals[0], {
    tool: 't1',
    title: 'mcp__notes__notes_add',
    reason: '',
    choices: [rememberChoice('mcp__notes__notes_add', { suggestions: CLAUDE_SUGGESTIONS })!.choice],
  })
  await harness.close()
})

test('Codex gets each group as a thread-scoped server with no approval mode of its own', () => {
  const http = { url: (name: string) => `http://127.0.0.1:1/x/${name}`, headers: { Authorization: 'Bearer s' } }
  assert.deepEqual(codexServers([{ name: 'notes', tools: [] }], http), {
    'mcp_servers.notes': { url: 'http://127.0.0.1:1/x/notes', http_headers: { Authorization: 'Bearer s' } },
  })
})

/** The request Codex 0.170 sends before an MCP tool call it has to ask about, as recorded. */
function elicitation(server: string, extra: Record<string, unknown> = {}) {
  return {
    threadId: 'main',
    turnId: 'turn-1',
    serverName: server,
    mode: 'form',
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      persist: ['session', 'always'],
      tool_name: 'notes_add',
      tool_description: 'Add a note.',
      tool_params: {},
      tool_params_display: [],
    },
    message: `Allow the ${server} MCP server to run tool "notes_add"?`,
    requestedSchema: { type: 'object', properties: {} },
    ...extra,
  }
}

test('a Codex MCP tool approval becomes an approval card with the longer approvals Codex can keep', () => {
  const host = new Set(['notes'])
  const offer = mcpApprovalOf(elicitation('notes'), host)!
  assert.deepEqual([offer.server, offer.tool], ['notes', 'notes_add'])
  assert.deepEqual(offer.request, {
    title: 'notes · notes_add',
    reason: 'Allow the notes MCP server to run tool "notes_add"?',
    choices: [{ id: 'session', label: 'Allow for this session / 本会话内都允许' }],
  })
  assert.deepEqual(offer.decide({ kind: 'allow' }), { action: 'accept' })
  assert.deepEqual(offer.decide({ kind: 'choice', id: 'session' }), { action: 'accept', _meta: { persist: 'session' } })
  assert.deepEqual(offer.decide({ kind: 'choice', id: 'always' }), { action: 'decline' }, 'not offered for a host server')
  assert.deepEqual(offer.decide({ kind: 'deny', message: 'no' }), { action: 'decline' })
  // A server from the user's own config can keep the rule for good.
  const own = mcpApprovalOf(elicitation('docs'), host)!
  assert.deepEqual(own.request.choices?.map((choice) => choice.id), ['session', 'always'])
  assert.deepEqual(own.decide({ kind: 'choice', id: 'always' }), { action: 'accept', _meta: { persist: 'always' } })
  // Codex lists a single longer approval as a plain string, and may list none.
  const single = elicitation('notes')
  single._meta = { ...single._meta, persist: 'session' as never }
  assert.deepEqual(mcpApprovalOf(single, host)!.request.choices?.map((choice) => choice.id), ['session'])
  const none = elicitation('notes')
  none._meta = { ...none._meta, persist: undefined as never }
  assert.equal(mcpApprovalOf(none, host)!.request.choices, undefined)
  // An MCP server's own form is not an approval.
  assert.equal(mcpApprovalOf({ serverName: 'notes', mode: 'form', message: 'Your name?', requestedSchema: {} }, host), undefined)
})

test('a Codex session asks about its MCP tool call on that call\'s card, a subagent\'s without one', async () => {
  const answers: ApprovalDecision[] = [{ kind: 'choice', id: 'session' }, { kind: 'deny' }, { kind: 'allow' }]
  const { approvals, interactions } = recording(() => answers.shift()!)
  const tools = hostTools({ groups: { notes: ['notes_add'] }, source: source(), endpoint: new McpEndpoint(), log: () => {} })!
  const harness = new CodexHarness({ command: 'codex' })
  const session = (await harness.open(
    { dshSessionId: 'session-x', cwd: '/tmp', origin: { kind: 'new' }, settings: {} },
    { interactions, tools, signal: new AbortController().signal, log: () => {} },
  )) as unknown as {
    threadId: string
    notification(method: string, params: Record<string, unknown>): void
    serverRequest(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
    close(): Promise<void>
  }
  session.threadId = 'main'
  const call = (id: string) => ({ type: 'mcpToolCall', id, server: 'notes', tool: 'notes_add', status: 'inProgress', arguments: {} })
  session.notification('item/started', { threadId: 'main', turnId: 'turn-1', item: call('exec-1') })
  session.notification('item/started', { threadId: 'main', turnId: 'turn-1', item: call('exec-2') })
  const signal = new AbortController().signal
  assert.deepEqual(await session.serverRequest('mcpServer/elicitation/request', elicitation('notes'), signal), {
    action: 'accept',
    _meta: { persist: 'session' },
  })
  assert.deepEqual(await session.serverRequest('mcpServer/elicitation/request', elicitation('notes'), signal), { action: 'decline' })
  assert.deepEqual(await session.serverRequest('mcpServer/elicitation/request', elicitation('notes', { threadId: 'child' }), signal), {
    action: 'accept',
  })
  assert.deepEqual(
    approvals.map((request) => [request.tool, request.title]),
    [
      ['exec-1', 'notes · notes_add'],
      ['exec-2', 'notes · notes_add'],
      ['mcp-approval-1', 'Subagent · notes · notes_add'],
    ],
  )
  // Anything else that asks through elicitation is still declined, without a card.
  assert.deepEqual(
    await session.serverRequest('mcpServer/elicitation/request', { threadId: 'main', serverName: 'notes', mode: 'url', url: 'https://x', message: 'Sign in' }, signal),
    { action: 'decline' },
  )
  assert.equal(approvals.length, 3)
  await session.close()
  tools.close()
})

test('skip-permissions allows by itself only a request with exactly one allow-once option', async () => {
  const { allowOnce } = await import('../src/host/harness/antigravity/permission.ts')
  const request = (kinds: string[]) =>
    ({ sessionId: 's', toolCall: { toolCallId: 'call_1' }, options: kinds.map((kind, index) => ({ optionId: `o${index}`, name: kind, kind })) }) as never
  assert.deepEqual(allowOnce(request(['reject_once', 'allow_once', 'allow_always'])), { outcome: { outcome: 'selected', optionId: 'o1' } })
  assert.equal(allowOnce(request(['allow_always', 'reject_once'])), undefined, 'without an allow-once option the user decides')
  assert.equal(allowOnce(request(['allow_once', 'allow_once'])), undefined, 'several are answers to pick from, not one approval')
})
