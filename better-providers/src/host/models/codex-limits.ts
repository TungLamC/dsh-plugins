/**
 * The context windows Codex allows a ChatGPT sign-in, from the endpoint the Codex
 * CLI reads its model list from: `GET chatgpt.com/backend-api/codex/models`. Each
 * listed model has the window Codex uses by default (`context_window`) and the
 * largest one a client may configure (`max_context_window`). The endpoint lists
 * only the models the account may use, and only those a client at
 * `client_version` supports, so the version sent is the latest Codex CLI release.
 */

import { isRecord } from './entries.ts'

const MODELS = 'https://chatgpt.com/backend-api/codex/models'
const CODEX_RELEASE = 'https://registry.npmjs.org/@openai/codex/latest'
const TIMEOUT_MS = 15_000
/** How long a looked-up Codex CLI version is used. */
const VERSION_TTL_MS = 6 * 60 * 60_000
const VERSION = /^\d+\.\d+\.\d+$/

export interface CodexWindow {
  /** The window Codex uses when none is configured. */
  defaultWindow: number
  /** The largest window a client may configure; absent when Codex sets none. */
  maxWindow?: number
}

export interface CodexLimits {
  /** The Codex CLI version the list was asked for. */
  clientVersion: string
  /** By model id, the models Codex lists for the account. */
  models: ReadonlyMap<string, CodexWindow>
}

/** Why the limits could not be read. */
export class LimitsFailure extends Error {
  readonly code: 'auth-expired' | 'forbidden' | 'unreachable' | 'invalid'

  constructor(code: LimitsFailure['code']) {
    super(code)
    this.code = code
  }
}

export interface LimitsDependencies {
  fetch: typeof globalThis.fetch
  now?(): number
}

export interface CodexLimitsReader {
  /** @throws {LimitsFailure} */
  read(auth: { token: string; accountId?: string }, signal: AbortSignal): Promise<CodexLimits>
}

function size(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

export function codexLimits(deps: LimitsDependencies): CodexLimitsReader {
  const now = deps.now ?? Date.now
  let version: { value: string; at: number } | undefined

  async function get(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    let response: Response
    try {
      response = await deps.fetch(url, { redirect: 'error', headers: { accept: 'application/json', ...headers }, signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) })
    } catch {
      signal.throwIfAborted()
      throw new LimitsFailure('unreachable')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new LimitsFailure(response.status === 401 ? 'auth-expired' : response.status === 403 ? 'forbidden' : 'unreachable')
    }
    try {
      return await response.json()
    } catch {
      throw new LimitsFailure('invalid')
    }
  }

  async function clientVersion(signal: AbortSignal): Promise<string> {
    if (version !== undefined && now() - version.at < VERSION_TTL_MS) return version.value
    const latest = await get(CODEX_RELEASE, {}, signal)
    const value = isRecord(latest) ? latest['version'] : undefined
    if (typeof value !== 'string' || !VERSION.test(value)) throw new LimitsFailure('invalid')
    version = { value, at: now() }
    return value
  }

  return {
    async read(auth, signal) {
      const client = await clientVersion(signal)
      const body = await get(`${MODELS}?client_version=${encodeURIComponent(client)}`, {
        authorization: `Bearer ${auth.token}`,
        ...auth.accountId === undefined ? {} : { 'chatgpt-account-id': auth.accountId },
        // Codex expects an originator on every request; pi-ai sends this one with dsh's model requests.
        originator: 'pi',
      }, signal)
      const listed = isRecord(body) ? body['models'] : undefined
      if (!Array.isArray(listed)) throw new LimitsFailure('invalid')
      const models = new Map<string, CodexWindow>()
      for (const entry of listed) {
        if (!isRecord(entry) || typeof entry['slug'] !== 'string') continue
        const defaultWindow = size(entry['context_window'])
        const maxWindow = size(entry['max_context_window'])
        // Codex falls back to the maximum when a model states no default.
        const window = defaultWindow ?? maxWindow
        if (window === undefined) continue
        models.set(entry['slug'], { defaultWindow: window, ...maxWindow === undefined ? {} : { maxWindow } })
      }
      return { clientVersion: client, models }
    },
  }
}
