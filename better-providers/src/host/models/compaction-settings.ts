/**
 * compaction-basic's configuration, read and written through dsh's configuration
 * editor. Its fields are not live, so dsh's settings service, which writes only
 * live fields, cannot write them: the editor validates the next configuration,
 * writes it into the profile, and has the loader restart compaction-basic with it.
 * The editor keeps no revision, so a write goes ahead only while the configuration
 * is still the one the change was made against.
 *
 * dsh's web app switches the top-level row off and runs a compaction-basic inside
 * every agent preset's own plugin list instead, with compaction-basic's defaults.
 * Those rows are not the editor's to write, so on such a profile the settings are
 * read as the defaults and cannot be written.
 */

import { isRecord } from './entries.ts'
import { stampOf, type CompactionSettings } from './context.ts'
import { WriteFailure } from './sync.ts'

/** compaction-basic's row id in dsh's base composition. */
export const COMPACTION_ROW = 'compaction-basic'

/** One loader entry as the configuration editor hands it out; `fiber` is there while it runs. */
interface EditorEntry {
  options: { id: string; config?: unknown }
  fiber?: unknown
}

/** The configuration editor's entries, `!!js` expressions unevaluated, and its write. */
export interface ConfigEditor {
  entries(): readonly EditorEntry[]
  edit(entry: never, change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

class Changed extends Error {}

export function compactionSettings(editor: ConfigEditor | undefined): CompactionSettings {
  const entry = (): EditorEntry | undefined => editor?.entries().find(item => item.options.id === COMPACTION_ROW)
  return {
    read() {
      const found = entry()
      if (found === undefined) return undefined
      if (found.fiber === undefined) return { raw: {}, perPreset: true }
      const config = found.options.config
      return { raw: isRecord(config) ? structuredClone(config) : {} }
    },

    async write(expected, next) {
      const found = entry()
      if (editor === undefined || found?.fiber === undefined) throw new WriteFailure('rejected', `${COMPACTION_ROW} is not running`)
      try {
        await editor.edit(found as never, (current) => {
          if (stampOf(current) !== expected) throw new Changed()
          return next(current)
        })
      } catch (error) {
        if (error instanceof Changed) throw new WriteFailure('conflict')
        const message = error instanceof Error ? error.message : String(error)
        if (/overrid/i.test(message)) throw new WriteFailure('overridden', message)
        throw new WriteFailure('rejected', message)
      }
    },
  }
}
