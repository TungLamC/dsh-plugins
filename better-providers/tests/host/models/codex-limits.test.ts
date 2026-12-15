import { describe, expect, it } from 'vitest'
import { codexLimits, LimitsFailure } from '../../../src/host/models/codex-limits.ts'

const RELEASE = 'https://registry.npmjs.org/@openai/codex/latest'
const signal = new AbortController().signal
const auth = { token: 'token-1', accountId: 'workspace-1' }

/** The shape `/backend-api/codex/models` answers with, cut down to what is read; made-up models. */
const LISTED = {
  models: [
    { slug: 'gpt-6.3-astra', context_window: 272_000, max_context_window: 872_000, visibility: 'list' },
    { slug: 'gpt-6.2-sol', context_window: 500_000, max_context_window: 872_000, visibility: 'list' },
    { slug: 'gpt-5.5', context_window: 272_000, max_context_window: 272_000, visibility: 'list' },
    { slug: 'only-max', max_context_window: 400_000 },
    { slug: 'no-window' },
    'not-a-model',
  ],
}

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function serve(answer: (url: string) => Response | Error) {
  const sent: { url: string; headers: Record<string, string> }[] = []
  let now = 0
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    sent.push({ url, headers: { ...init?.headers as Record<string, string> } })
    const reply = answer(url)
    if (reply instanceof Error) throw reply
    return reply
  }) as typeof globalThis.fetch
  return { reader: codexLimits({ fetch, now: () => now }), sent, advance: (ms: number) => { now += ms } }
}

const codex = (models: unknown = LISTED, status = 200) => (url: string): Response => url === RELEASE ? json({ version: '0.177.4' }) : json(models, status)

describe('Codex limits', () => {
  it('asks for the account\'s models as the latest Codex CLI, and reads each one\'s default and maximum window', async () => {
    const { reader, sent } = serve(codex())
    const limits = await reader.read(auth, signal)
    expect(sent.map(request => request.url)).toEqual([RELEASE, 'https://chatgpt.com/backend-api/codex/models?client_version=0.177.4'])
    expect(sent[1]!.headers).toMatchObject({ authorization: 'Bearer token-1', 'chatgpt-account-id': 'workspace-1', originator: 'pi' })
    expect(limits.clientVersion).toBe('0.177.4')
    expect([...limits.models]).toEqual([
      ['gpt-6.3-astra', { defaultWindow: 272_000, maxWindow: 872_000 }],
      ['gpt-6.2-sol', { defaultWindow: 500_000, maxWindow: 872_000 }],
      ['gpt-5.5', { defaultWindow: 272_000, maxWindow: 272_000 }],
      ['only-max', { defaultWindow: 400_000, maxWindow: 400_000 }],
    ])
  })

  it('looks the Codex CLI version up again only after a while', async () => {
    const { reader, sent, advance } = serve(codex())
    await reader.read(auth, signal)
    await reader.read(auth, signal)
    expect(sent.filter(request => request.url === RELEASE)).toHaveLength(1)
    advance(7 * 60 * 60_000)
    await reader.read(auth, signal)
    expect(sent.filter(request => request.url === RELEASE)).toHaveLength(2)
  })

  it('names why the limits could not be read', async () => {
    const failure = (answer: (url: string) => Response | Error) => serve(answer).reader.read(auth, signal).then(() => undefined, (error: unknown) => error)
    expect(await failure(codex({}, 401))).toEqual(new LimitsFailure('auth-expired'))
    expect(await failure(codex({}, 403))).toEqual(new LimitsFailure('forbidden'))
    expect(await failure(codex({}, 502))).toEqual(new LimitsFailure('unreachable'))
    expect(await failure(url => url === RELEASE ? json({ version: '0.177.4' }) : new TypeError('fetch failed'))).toEqual(new LimitsFailure('unreachable'))
    expect(await failure(codex({ data: [] }))).toEqual(new LimitsFailure('invalid'))
    expect(await failure(() => json({ version: 'latest' }))).toEqual(new LimitsFailure('invalid'))
  })
})
