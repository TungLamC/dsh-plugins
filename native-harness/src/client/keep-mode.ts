/**
 * A blank session the page reuses keeps the agent mode it has.
 *
 * Opening a workspace (its picker, the sidebar's new session, dsh's own "New
 * session") reuses a blank session that is already there and names no mode, and
 * the Host then switches that session to its default mode. When the blank runs
 * on another engine than the default does, that is a switch between engines in
 * place: the Agent layer can only rebuild the session, and the page keeps the
 * instance it had flagged as removed, its composer disabled until a reload.
 *
 * So the page's `ctx.sessions.create` is wrapped: a call that names a session
 * to reuse and no mode is given the mode that session lists. The service is
 * not this plugin's (dsh's Session controller, or a facade over it), which is
 * why the wrap is undone when the plugin goes.
 */

/** What dsh's `ctx.sessions.create` takes. */
export interface CreateOptions {
  workspaceId?: string
  cwd?: string
  /** The blank session to reuse. */
  sessionId?: string
  agentPreset?: string
}

/** The page's Session service, as far as this reads it. */
export interface SessionsPort {
  list: { getSnapshot(): { byId: Record<string, { projectionValues?: { agentPreset?: unknown } } | undefined> } }
  create(options?: CreateOptions): Promise<string>
}

/** The Host's answers for a mode it cannot run: dsh's `agent-preset-registry`. */
const GONE: ReadonlySet<string> = new Set(['agent-preset/not-found', 'agent-preset/invalid'])

/** Wrap `sessions.create`; returns the undo. */
export function keepBlankModes(sessions: SessionsPort): () => void {
  const original = sessions.create
  // A class instance has `create` from its prototype: the wrap is then an own property, and undoing removes it.
  const own = Object.hasOwn(sessions, 'create')
  sessions.create = function (this: unknown, options?: CreateOptions): Promise<string> {
    const listed = options?.sessionId === undefined || options.agentPreset !== undefined
      ? undefined
      : sessions.list.getSnapshot().byId[options.sessionId]?.projectionValues?.agentPreset
    if (typeof listed !== 'string') return original.call(this, options)
    return original.call(this, { ...options, agentPreset: listed }).catch((error: unknown) => {
      // The listed mode no longer exists there: reuse the blank as the caller asked, the way dsh restores one at startup.
      if (!GONE.has((error as { rpcError?: { code?: unknown } } | null)?.rpcError?.code as string)) throw error
      return original.call(this, options)
    })
  }
  return () => {
    if (own) sessions.create = original
    else delete (sessions as Partial<SessionsPort>).create
  }
}
