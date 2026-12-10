/** The preset entry against dsh's installed command registry: where its commands apply. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import Commands, { type CommandInvocation } from '@deepseek-ai/dsh-commands'
import * as Preset from '../src/host/preset.ts'
import { agentWorld, settle } from './agent-support.ts'

test("the preset entry's /permission shadows dsh's own, and its /native and /compact exist, for the preset's agents only", async () => {
  const world = await agentWorld()
  const { ctx, agent } = world
  const calls: unknown[][] = []
  class FakeNativeHarness extends Service {
    readonly bridge = {
      observe: () => {
        throw new Error('the observation tool does not run here')
      },
    }
    constructor(host: Context) {
      super(host, 'nativeHarness')
    }
    async permission(target: Agent, harness: string, argument: string) {
      calls.push([target, harness, argument])
      return { kind: 'success' as const, text: 'native' }
    }
    async native(target: Agent, harness: string, argument: string) {
      calls.push(['native', target, harness, argument])
      return { kind: 'success' as const, text: 'model fable' }
    }
    async compact(target: Agent, harness: string, instructions: string) {
      calls.push(['compact', target, harness, instructions])
      return { kind: 'success' as const, text: 'compacting' }
    }
  }
  await ctx.plugin(Commands)
  await ctx.plugin(FakeNativeHarness)
  ctx.commands.register({ name: 'permission', description: "dsh's own", handler: () => ({ kind: 'success', text: 'dsh' }) })
  // A preset's plugins mount in a scope its agents see; the agent's own scope stands in for it.
  await agent.scope.ctx.plugin(Preset, { harness: 'codex' })
  await settle()

  const other = {} as Agent
  assert.equal(ctx.commands.find(other, 'permission')?.description, "dsh's own")
  const scoped = ctx.commands.find(agent, 'permission')
  assert.match(scoped?.description ?? '', /native permission mode/)
  assert.equal(ctx.commands.list(agent).filter((command) => command.name === 'permission').length, 1)

  const invocation: CommandInvocation = {
    commandId: 'command-1' as CommandInvocation['commandId'],
    agent,
    rawInput: ' danger-full-access',
    attachments: [],
    signal: new AbortController().signal,
  }
  const result = await scoped!.handler(invocation)
  assert.deepEqual(result, { kind: 'success', text: 'native' })
  assert.deepEqual(calls, [[agent, 'codex', ' danger-full-access']])

  // `/native` exists only in the preset's scope.
  assert.equal(ctx.commands.find(other, 'native'), undefined)
  const native = ctx.commands.find(agent, 'native')
  assert.deepEqual(await native!.handler({ ...invocation, rawInput: ' model fable' }), { kind: 'success', text: 'model fable' })
  assert.deepEqual(calls.at(-1), ['native', agent, 'codex', ' model fable'])

  // `/compact` too: dsh's own is not mounted for a native preset, and generic clients send the name.
  assert.equal(ctx.commands.find(other, 'compact'), undefined)
  const compact = ctx.commands.find(agent, 'compact')
  assert.equal(compact?.input, undefined)
  assert.deepEqual(await compact!.handler({ ...invocation, rawInput: ' keep the API notes' }), { kind: 'success', text: 'compacting' })
  assert.deepEqual(calls.at(-1), ['compact', agent, 'codex', ' keep the API notes'])

  await world.close()
  // The commands leave with the scope.
  assert.equal(ctx.commands.find(agent, 'permission')?.description, "dsh's own")
  assert.equal(ctx.commands.find(agent, 'native'), undefined)
  assert.equal(ctx.commands.find(agent, 'compact'), undefined)
})
