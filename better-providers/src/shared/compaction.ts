/**
 * When dsh's compaction (dsh-compaction-basic) condenses a conversation on a
 * model, computed as it computes it, so the card can show it and the Host can
 * refuse settings dsh would reject when it first uses the model. W is the model's
 * context window and O the output cap dsh reserves for its requests: the cap the
 * request or the route sets, 0 when neither does.
 */

/** compaction-basic's own defaults. */
export const COMPACTION_DEFAULTS = { thresholdRatio: 0.8, headroomTokens: 65_536, retainRatio: 0.16 } as const

export interface CompactionInput {
  contextWindow: number
  reservedOutput: number
  thresholdRatio: number
  headroomTokens: number
  /** What it keeps verbatim: a share of W − O, or a number of tokens. */
  retain: { ratio: number } | { tokens: number }
}

export type CompactionPlan =
  | {
    ok: true
    /** The conversation size at which it compacts. */
    trigger: number
    /** Room the request still has for its answer when compaction starts: W − trigger. */
    outputRoom: number
    /** The newest part kept verbatim. */
    retained: number
  }
  /** Why dsh would refuse these settings on the model. */
  | { ok: false; reason: 'no-room' | 'ratio' | 'retain' }

export function compactionPlan(input: CompactionInput): CompactionPlan {
  const { contextWindow: window, reservedOutput: output, thresholdRatio: ratio, headroomTokens: headroom } = input
  if (!(ratio > 0 && ratio <= 1)) return { ok: false, reason: 'ratio' }
  const budget = window - output - headroom
  if (budget <= 0) return { ok: false, reason: 'no-room' }
  if ('ratio' in input.retain && input.retain.ratio >= ratio) return { ok: false, reason: 'ratio' }
  const trigger = Math.floor(Math.min(window * ratio, budget))
  const retained = 'tokens' in input.retain ? input.retain.tokens : Math.floor((window - output) * input.retain.ratio)
  if (retained >= trigger) return { ok: false, reason: 'retain' }
  return { ok: true, trigger, outputRoom: window - trigger, retained }
}
