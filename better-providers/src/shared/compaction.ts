/**
 * When dsh's compaction (dsh-compaction-basic) condenses a conversation on a
 * model, with its default settings, which every agent preset of dsh's web app
 * runs with: at `floor(min(W × 0.9, W − 32,768))`, where W is the model's context
 * window. The context card shows it beside each window, and a window too small
 * for compaction to work is refused.
 */

const THRESHOLD_RATIO = 0.9
const HEADROOM_TOKENS = 32_768

export type CompactionPoint =
  | {
    ok: true
    /** The conversation size at which it compacts. */
    trigger: number
    /** Room the request still has for its answer when compaction starts: W − trigger. */
    outputRoom: number
  }
  /** The window leaves compaction no room: dsh would skip automatic compaction on the model. */
  | { ok: false }

export function compactionPoint(contextWindow: number): CompactionPoint {
  const budget = contextWindow - HEADROOM_TOKENS
  // compaction-basic also refuses a trigger that leaves its summary under 16,384 tokens; the headroom always leaves more.
  if (budget <= 0) return { ok: false }
  const trigger = Math.floor(Math.min(contextWindow * THRESHOLD_RATIO, budget))
  return { ok: true, trigger, outputRoom: contextWindow - trigger }
}
