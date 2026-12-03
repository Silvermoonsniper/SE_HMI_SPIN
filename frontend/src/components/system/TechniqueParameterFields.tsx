export function techniqueFieldValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? ''
}

export interface TechniqueFieldRule {
  type?: string
  title?: string
  description?: string
  default?: unknown
  minimum?: number
  maximum?: number
  enum?: string[]
}

export function techniqueParameterPatch(parameters: Record<string, unknown>, draft: Record<string, string>,
  rules?: Record<string, TechniqueFieldRule>) {
  const entries = Object.entries(parameters).flatMap(([key, original]) => {
    const raw = draft[key]
    const rule = rules?.[key]
    if (raw === techniqueFieldValue(original)) return []
    let value: unknown = raw
    if (typeof original === 'number' || rule?.type === 'number' || rule?.type === 'integer') {
      if (!raw.trim() || !Number.isFinite(Number(raw))) throw new Error(`${key} must be a finite number.`)
      const number = Number(raw)
      if (rule?.type === 'integer' && !Number.isInteger(number)) throw new Error(`${key} must be a whole number.`)
      if (rule?.minimum !== undefined && number < rule.minimum) throw new Error(`${key} must be at least ${rule.minimum}.`)
      if (rule?.maximum !== undefined && number > rule.maximum) throw new Error(`${key} must be at most ${rule.maximum}.`)
      value = number
    } else if (typeof original === 'boolean' || rule?.type === 'boolean') {
      value = raw === 'true'
    } else if (typeof original !== 'string' && rule?.type !== 'string') {
      try { value = JSON.parse(raw) } catch { throw new Error(`${key} must contain valid JSON.`) }
      if (Array.isArray(original) && !Array.isArray(value)) throw new Error(`${key} must be a JSON array.`)
      if (original && !Array.isArray(original) && (!value || typeof value !== 'object' || Array.isArray(value))) {
        throw new Error(`${key} must be a JSON object.`)
      }
    }
    return [[key, value] as const]
  })
  return Object.fromEntries(entries)
}

export function techniqueParameterDraft(parameters: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key, techniqueFieldValue(value)]))
}

interface Props {
  parameters: Record<string, unknown>
  draft: Record<string, string>
  rules?: Record<string, TechniqueFieldRule>
  disabled?: boolean
  onChange: (draft: Record<string, string>) => void
}

export function TechniqueParameterFields({ parameters, draft, rules, disabled, onChange }: Props) {
  return <>{Object.entries(parameters).map(([key, value]) => {
    const rule = rules?.[key]
    const choices = typeof value === 'boolean' ? ['true', 'false'] : rule?.enum
    const numeric = typeof value === 'number' || rule?.type === 'integer' || rule?.type === 'number'
    const label = rule?.title ?? key.replace(/_/g, ' ')
    const units = rule?.description?.match(/\[([^\]]+)\]\s*$/)?.[1]
    const settings = { 'aria-label': rules ? label : key, title: rule?.description, disabled, value: draft[key] }
    const change = (event: { target: { value: string } }) => onChange({ ...draft, [key]: event.target.value })
    return <label key={key}>
      <span>{label}{units && ` (${units})`}</span>
      {choices ? <select {...settings} onChange={change}>
        {choices.map((choice) => <option key={choice} value={choice}>{choice.replace(/_/g, ' ')}</option>)}
      </select> : typeof value === 'object'
        ? <textarea {...settings} rows={4} onChange={change} />
        : <input {...settings} type={numeric ? 'number' : 'text'} step={rule?.type === 'integer' ? 1 : 'any'}
          min={rule?.minimum} max={rule?.maximum} required={numeric} onChange={change} />}
    </label>
  })}</>
}
