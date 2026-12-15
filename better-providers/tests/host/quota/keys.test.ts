import { describe, expect, it } from 'vitest'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { createKeyAccounts, piAiProfile, type KeyProfile } from '../../../src/host/quota/keys.ts'

const ROUTE = 'minimax-cn'
const DEFAULT = 'https://api.minimaxi.com/anthropic'
const signal = new AbortController().signal

function harness(initial: { profile?: KeyProfile; refs?: Record<string, string>; record?: CredentialRecord } = {}) {
  let profile = initial.profile
  const refs: Record<string, string> = { ...initial.refs }
  let record = initial.record
  const resolved: string[] = []
  const accounts = createKeyAccounts({
    routes: { [ROUTE]: { baseUrl: DEFAULT, accepts: key => key.startsWith('sk-cp-') } },
    profile: () => profile,
    resolveRef: async (ref) => {
      resolved.push(ref)
      return refs[ref]
    },
    readRecord: async () => record,
  })
  return {
    accounts, resolved,
    setProfile(next: KeyProfile | undefined) { profile = next },
    setRef(ref: string, value: string) { refs[ref] = value },
    setRecord(next: CredentialRecord | undefined) { record = next },
  }
}

describe('key accounts', () => {
  it('reads with the key the profile\'s reference names, sent where the profile\'s requests go', async () => {
    const h = harness({ profile: { apiKeyEnv: 'MINIMAX_CN_API_KEY', baseURL: 'https://api.minimax.cn/anthropic' }, refs: { MINIMAX_CN_API_KEY: ' sk-cp-one\n' } })
    const auth = await h.accounts.resolve(ROUTE, signal)
    expect(auth).toEqual({ identity: expect.stringMatching(/^[0-9a-f]{64}$/), token: 'sk-cp-one', baseUrl: 'https://api.minimax.cn/anthropic' })
    expect(await h.accounts.identity(ROUTE)).toBe(auth?.identity)
    expect(auth?.identity).not.toContain('sk-cp-one')
    expect(h.resolved).toContain('MINIMAX_CN_API_KEY')
  })

  it('falls back to the endpoint pi-ai ships, and to the route\'s stored key without a reference', async () => {
    const h = harness({ record: { kind: 'api-key', key: 'sk-cp-stored' } })
    expect(await h.accounts.resolve(ROUTE, signal)).toMatchObject({ token: 'sk-cp-stored', baseUrl: DEFAULT })
    h.setProfile({ baseURL: 'https://api.minimax.cn/anthropic' })
    expect(await h.accounts.resolve(ROUTE, signal)).toMatchObject({ token: 'sk-cp-stored', baseUrl: 'https://api.minimax.cn/anthropic' })
    expect(h.resolved).toHaveLength(0)
  })

  it('takes a named reference alone, never the stored key, as llm-pi-ai does', async () => {
    const h = harness({ profile: { apiKeyEnv: 'MINIMAX_CN_API_KEY' }, record: { kind: 'api-key', key: 'sk-cp-stored' } })
    expect(await h.accounts.identity(ROUTE)).toBeUndefined()
  })

  it('has no account for a pay-as-you-go key, a sign-in record, nothing, or another route', async () => {
    const h = harness({ profile: { apiKeyEnv: 'KEY' }, refs: { KEY: 'sk-api-paygo' } })
    expect(await h.accounts.identity(ROUTE)).toBeUndefined()
    expect(await h.accounts.resolve(ROUTE, signal)).toBeUndefined()
    h.setProfile(undefined)
    h.setRecord({ kind: 'grant', payload: { type: 'oauth' } })
    expect(await h.accounts.identity(ROUTE)).toBeUndefined()
    h.setRecord(undefined)
    expect(await h.accounts.identity(ROUTE)).toBeUndefined()
    h.setRecord({ kind: 'api-key', key: 'sk-cp-stored' })
    expect(await h.accounts.identity('openai-codex')).toBeUndefined()
  })

  it('is another account for another key or another endpoint', async () => {
    const h = harness({ profile: { apiKeyEnv: 'KEY' }, refs: { KEY: 'sk-cp-one' } })
    const first = await h.accounts.identity(ROUTE)
    h.setRef('KEY', 'sk-cp-two')
    const second = await h.accounts.identity(ROUTE)
    h.setProfile({ apiKeyEnv: 'KEY', baseURL: 'https://api.minimax.cn/anthropic' })
    const third = await h.accounts.identity(ROUTE)
    expect(new Set([first, second, third]).size).toBe(3)
    h.setProfile({ apiKeyEnv: 'KEY' })
    expect(await h.accounts.identity(ROUTE)).toBe(second)
  })
})

describe('pi-ai profile', () => {
  const settings = (value: unknown) => ({ describe: () => [{ ns: 'other', value: {} }, { ns: 'llm-pi-ai', value }] as never })

  it('reads the reference and endpoint of a route from llm-pi-ai\'s live settings', () => {
    const value = { providers: { [ROUTE]: { apiKeyEnv: 'MINIMAX_CN_API_KEY', baseURL: 'https://api.minimax.cn/anthropic', models: [] } } }
    expect(piAiProfile(settings(value), ROUTE)).toEqual({ apiKeyEnv: 'MINIMAX_CN_API_KEY', baseURL: 'https://api.minimax.cn/anthropic' })
    expect(piAiProfile(settings({ providers: { [ROUTE]: { apiKeyEnv: '', baseURL: 7 } } }), ROUTE)).toEqual({})
  })

  it('has none for a route the settings do not name, or without settings', () => {
    expect(piAiProfile(settings({ providers: {} }), ROUTE)).toBeUndefined()
    expect(piAiProfile(settings(undefined), ROUTE)).toBeUndefined()
    expect(piAiProfile({ describe: () => [] }, ROUTE)).toBeUndefined()
    expect(piAiProfile(undefined, ROUTE)).toBeUndefined()
  })
})
