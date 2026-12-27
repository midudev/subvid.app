// Filled from the localized session template before controllers are created.
export const I18N: Record<string, unknown> & {
  langNames?: Record<string, string>
  presets?: Record<string, string>
} = {}

export function fmt(str: string, vars?: Record<string, unknown>): string {
  return String(str).replace(/\{(\w+)\}/g, (_, k) =>
    vars && vars[k] != null ? String(vars[k]) : "",
  )
}

export function tt(path: string, vars?: Record<string, unknown>): string {
  const value = path
    .split(".")
    .reduce<unknown>((acc, key) =>
      acc && typeof acc === "object" ? (acc as Record<string, unknown>)[key] : undefined, I18N)
  const str = value == null ? path : String(value)
  return vars ? fmt(str, vars) : str
}

export const langName = (code: string): string => I18N.langNames?.[code] || code
