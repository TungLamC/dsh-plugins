import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fileHandleText, type ContentBlock, type FileBlock } from '@deepseek-ai/dsh-llm'
import { composeInput, fileText, type InputParts } from '../src/host/bridge/input.ts'
import type { NativeCommand } from '../src/shared/types.ts'

const ref = (name: string) =>
  ({ attachmentId: `sha256:${'5baf'.repeat(16)}`, name, bytes: 8217 }) as FileBlock['attachment']
const file = (name: string): FileBlock => ({ type: 'file', attachment: ref(name) })
const text = (value: string): ContentBlock => ({ type: 'text', text: value })

const review = { name: 'review' } as NativeCommand
const parts = (overrides: Partial<InputParts> = {}): InputParts => ({
  image: () => {
    throw new Error('no images in these tests')
  },
  file: (block) => `<${block.attachment.name}>`,
  command: async (token) => (token === 'review' ? review : undefined),
  ...overrides,
})
const compose = (content: ContentBlock[][], overrides?: Partial<InputParts>) =>
  composeInput(
    'm1',
    content.map((blocks, index) => ({ id: `m${index + 1}`, content: blocks })),
    parts(overrides),
  )

test('a file is handed to the harness as the text dsh gives its own agents', () => {
  const path = '/home/u/.dsh/attachments/v1/files/5b/5baf/tasks.csv'
  const handle = fileText(ref('tasks.csv'), () => path)
  assert.equal(handle, fileHandleText(ref('tasks.csv'), path))
  assert.match(handle, /"tasks\.csv" \(8217 bytes/)
  assert.ok(handle.includes(path))
})

test('a file the host has no path for says so instead of vanishing', () => {
  const unreachable = fileHandleText(ref('tasks.csv'), undefined)
  assert.equal(fileText(ref('tasks.csv'), () => undefined), unreachable)
  // A reference the attachment store refuses must not fail the whole input.
  assert.equal(
    fileText(ref('tasks.csv'), () => {
      throw new Error('ATTACHMENT_INVALID_REF')
    }),
    unreachable,
  )
  assert.match(unreachable, /cannot access a readable path/)
})

test("a message's files follow its text, each set apart by a blank line", async () => {
  // The composer puts the files first; the person's words still lead.
  const input = await compose([[file('a.csv'), text('can you see '), text('these?'), file('b.csv')]])
  assert.equal(input.text, 'can you see these?\n\n<a.csv>\n\n<b.csv>')
  assert.deepEqual(input.images, [])
})

test('a message that is only a file is its handle', async () => {
  assert.equal((await compose([[file('a.csv')]])).text, '<a.csv>')
})

test('each message keeps its own files when several are sent as one input', async () => {
  const input = await compose([[file('a.csv'), text('first')], [text('second')], [file('c.csv')]])
  assert.equal(input.text, 'first\n\n<a.csv>\n\nsecond\n\n<c.csv>')
})

test('a leading native command is still picked when a file comes with it', async () => {
  const bare = await compose([[file('a.csv'), text('/review')]])
  assert.equal(bare.command, review)
  assert.equal(bare.text, '<a.csv>')
  const argued = await compose([[file('a.csv'), text('/review the totals')]])
  assert.equal(argued.command, review)
  assert.equal(argued.text, 'the totals\n\n<a.csv>')
})
