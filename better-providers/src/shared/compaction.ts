/**
 * When dsh's compaction (dsh-compaction-basic) condenses a conversation on a
 * model, with its default settings, which every agent preset of dsh's web app
 * runs with: at `floor(min(W × 0.8, W − O − 65,536))`, where W is the model's
 * context window and O the output cap dsh reserves for its requests (the cap the
 * route sets for the model, 0 when it sets none). The context card shows it beside
 * each window, and a window too small for compaction to work is refused.
 */

const THRESHOLD_RATIO = 0.8
const HEADROOM_TOKENS = 65_536
const RETAIN_RATIO = 0.16

export type CompactionPoint =
  | {
    ok: true
    /** The conversation size at which it compacts. */
    trigger: number
    /** Room the request still has for its answer when compaction starts: W − trigger. */
    outputRoom: number
  }
  /** The window leaves compaction no room: dsh would refuse to use the model. */
  | { ok: false }

export function compactionPoint(contextWindow: number, reservedOutput: number): CompactionPoint {
  const budget = contextWindow - reservedOutput - HEADROOM_TOKENS
  if (budget <= 0) return { ok: false }
  const trigger = Math.floor(Math.min(contextWindow * THRESHOLD_RATIO, budget))
  // compaction-basic also refuses a window whose verbatim tail would not fit below the trigger.
  if (Math.floor((contextWindow - reservedOutput) * RETAIN_RATIO) >= trigger) return { ok: false }
  return { ok: true, trigger, outputRoom: contextWindow - trigger }
}
