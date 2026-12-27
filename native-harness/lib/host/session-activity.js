/** Only publish identifiers. Task titles may include commands or user input. */
export function installTaskActivity(ctx, tasks) {
    const list = async (sessionId) => (await tasks(sessionId)).map(({ id }) => ({ id }));
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
        const items = await list(sessionId);
        const rest = await next();
        return items.length ? [{ kind: 'native-task', items }, ...rest] : rest;
    });
    ctx.provide('nativeTaskActivity', { list });
}
