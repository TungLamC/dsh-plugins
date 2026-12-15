import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Http } from '../../../src/host/quota/http.ts'
import { isSubscriptionKey, minimaxQuota, remainsUrl } from '../../../src/host/quota/minimax.ts'
import type { QuotaAuth } from '../../../src/host/quota/tracker.ts'

const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../../fixtures/minimax/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>
const AUTH: QuotaAuth = { identity: 'id', token: 'sk-cp-key', baseUrl: 'https://api.minimaxi.com/anthropic' }
const NOW = Date.parse('2027-01-03T12:00:00+08:00')
const signal = new AbortController().signal

/** A provider answering every request with `reply`: a body, or a bare HTTP status. */
function provider(reply: unknown) {
  const sent: { url: string; headers: Record<string, string> }[] = []
  const http: Http = {
    now: () => NOW,
    async fetch(input, init) {
      sent.push({ url: String(input), headers: Object.fromEntries(Object.entries(init?.headers ?? {})) as Record<string, string> })
      return typeof reply === 'number' ? new Response('{}', { status: reply }) : Response.json(reply)
    },
  }
  return { http, sent }
}

const refused = (status_code: number) => ({ base_resp: { status_code, status_msg: 'refused' } })

describe('minimax usage', () => {
  it('reads the 5-hour and weekly windows of each group as the share used', async () => {
    const { http, sent } = provider(fixture('remains'))
    await expect(minimaxQuota(http).read(AUTH, signal)).resolves.toEqual({
      pools: [{
        id: 'general',
        windows: [
          { id: 'five-hour', span: 'five-hour', usedPercent: 40, resetsAt: Date.parse('2027-01-03T15:00:00+08:00') },
          { id: 'weekly', span: 'weekly', usedPercent: 15, resetsAt: Date.parse('2027-01-08T21:00:00+08:00') },
        ],
      }],
      balances: [],
    })
    expect(sent).toEqual([{
      url: 'https://api.minimaxi.com/v1/token_plan/remains',
      headers: { accept: 'application/json', authorization: 'Bearer sk-cp-key' },
    }])
  })

  it('keeps the first group of a name, works out a missing end from the time left, and leaves out an empty window', async () => {
    const { http } = provider({
      model_remains: [
        { model_name: 'general', current_interval_remaining_percent: 100, remains_time: 60_000 },
        { model_name: 'general', current_interval_remaining_percent: 0 },
        { current_weekly_remaining_percent: 0 },
      ],
    })
    await expect(minimaxQuota(http).read(AUTH, signal)).resolves.toEqual({
      pools: [
        { id: 'general', windows: [{ id: 'five-hour', span: 'five-hour', usedPercent: 0, resetsAt: NOW + 60_000 }] },
        { id: 'group-3', windows: [{ id: 'weekly', span: 'weekly', usedPercent: 100 }] },
      ],
      balances: [],
    })
  })

  it('reports a refused key, whether in base_resp or as a 401', async () => {
    for (const reply of [refused(1004), refused(2049), 401]) {
      await expect(minimaxQuota(provider(reply).http).read(AUTH, signal)).rejects.toMatchObject({ issue: { code: 'key-rejected' }, refused: true })
    }
  })

  it('reports rate limiting, other failures, and a reply without groups', async () => {
    await expect(minimaxQuota(provider(refused(1002)).http).read(AUTH, signal)).rejects.toMatchObject({ issue: { code: 'rate-limited' } })
    await expect(minimaxQuota(provider(refused(1013)).http).read(AUTH, signal)).rejects.toMatchObject({ issue: { code: 'request-failed' } })
    await expect(minimaxQuota(provider(404).http).read(AUTH, signal)).rejects.toMatchObject({ issue: { code: 'request-failed' } })
    await expect(minimaxQuota(provider({ base_resp: { status_code: 0 } }).http).read(AUTH, signal)).rejects.toMatchObject({ issue: { code: 'invalid-response' } })
  })

  it('sends nothing without a base URL it can address', async () => {
    for (const auth of [{ ...AUTH, baseUrl: undefined }, { ...AUTH, baseUrl: 'not a url' }]) {
      const { http, sent } = provider(fixture('remains'))
      await expect(minimaxQuota(http).read(auth, signal)).rejects.toMatchObject({ issue: { code: 'request-failed' } })
      expect(sent).toHaveLength(0)
    }
  })
})

describe('minimax endpoint and keys', () => {
  it('puts the usage path in place of the API path of the base URL, keeping a prefix', () => {
    expect(remainsUrl('https://api.minimax.cn/anthropic')).toBe('https://api.minimax.cn/v1/token_plan/remains')
    expect(remainsUrl('https://api.minimax.io/anthropic/')).toBe('https://api.minimax.io/v1/token_plan/remains')
    expect(remainsUrl('https://api.minimaxi.com/v1')).toBe('https://api.minimaxi.com/v1/token_plan/remains')
    expect(remainsUrl('https://api.minimaxi.com/anthropic/v1')).toBe('https://api.minimaxi.com/v1/token_plan/remains')
    expect(remainsUrl('https://api.minimaxi.com')).toBe('https://api.minimaxi.com/v1/token_plan/remains')
    expect(remainsUrl('http://relay.example:8080/mm/anthropic?x=1')).toBe('http://relay.example:8080/mm/v1/token_plan/remains')
    expect(remainsUrl('ftp://api.minimaxi.com/anthropic')).toBeUndefined()
    expect(remainsUrl('api.minimaxi.com/anthropic')).toBeUndefined()
  })

  it('reads only a subscription key', () => {
    expect(isSubscriptionKey('sk-cp-abc')).toBe(true)
    expect(isSubscriptionKey('sk-api-abc')).toBe(false)
    expect(isSubscriptionKey('eyJhbGciOi')).toBe(false)
  })
})
