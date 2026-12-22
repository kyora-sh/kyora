const sources = new WeakMap<AbortSignal, AbortSignal[]>()

/**
 * AbortSignal.any that keeps the signals it joins for as long as it is itself in use. Node 22.15 and 23.11 collect an
 * AbortSignal.timeout that only a combined signal refers to, and it then never fires.
 */
export function anySignal(signals: AbortSignal[]): AbortSignal {
  const signal = AbortSignal.any(signals)
  sources.set(signal, signals)
  return signal
}
