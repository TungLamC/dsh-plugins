/** Expose live native work after the main Agent turn has ended. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionActivityItem } from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-workspace/types'

declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    'native-task': true
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    nativeTaskActivity: { list(sessionId: SessionId): Promise<SessionActivityItem[]> }
  }
}

/** Only publish identifiers. Task titles may include commands or user input. */
export function installTaskActivity(ctx: Context, tasks: (id: SessionId) => Promise<readonly { id: string }[]>): void {
  const list = async (sessionId: SessionId) => (await tasks(sessionId)).map(({ id }) => ({ id }))
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    const items = await list(sessionId)
    const rest = await next()
    return items.length ? [{ kind: 'native-task', items }, ...rest] : rest
  })
  ctx.provide('nativeTaskActivity', { list })
}
