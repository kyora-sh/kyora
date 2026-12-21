export type DesktopQuality = { preset: "low" | "mid" | "high" } | { preset: "custom"; maxFps: number; maxMbps: number }
export interface QualityState {
  requested: DesktopQuality
  applied: DesktopQuality | null
  revision: string
}

export function isQuality(value: unknown): value is DesktopQuality {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const { preset, maxFps, maxMbps } = value as Record<string, unknown>
  const count = Object.keys(value).length
  if (preset !== "custom") return count === 1 && (preset === "low" || preset === "mid" || preset === "high")
  return count === 3 && typeof maxFps === "number" && Number.isInteger(maxFps) && maxFps >= 10 && maxFps <= 30
    && typeof maxMbps === "number" && Number.isInteger(maxMbps) && maxMbps >= 1 && maxMbps <= 30
}

export function isRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value)
}

export function isQualityState(value: unknown): value is QualityState {
  if (!value || typeof value !== "object") return false
  const { requested, applied, revision } = value as QualityState
  return isQuality(requested) && (applied === null || isQuality(applied)) && isRevision(revision)
}
