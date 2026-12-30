/** A value components read with `useSyncExternalStore`. */
export interface Observed<T> {
  subscribe(listener: () => void): () => void
  getSnapshot(): T
}
