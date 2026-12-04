import { api } from '../../api/client'
import type { DeviceInfo } from '../../api/types'
import { resolveDeviceAddr } from './deviceUtils'
import type { TechniqueFieldRule } from './TechniqueParameterFields'

type TechniqueFields = Record<string, TechniqueFieldRule>
type TechniqueSchemas = Record<string, TechniqueFields>

const numeric = (value: number, minimum?: number, maximum?: number, units?: string): TechniqueFieldRule => ({
  type: 'number', default: value, minimum, maximum, description: units ? `[${units}]` : undefined,
})
const integer = (value: number, minimum: number, maximum: number): TechniqueFieldRule => ({ type: 'integer', default: value, minimum, maximum })
const flag = (value: boolean): TechniqueFieldRule => ({ type: 'boolean', default: value })
const choice = (...values: string[]): TechniqueFieldRule => ({ type: 'string', default: values[0], enum: values })

// Nodebook's vendor-neutral defaults for saved spots opened without a live schema.
const sampled = { sample_period: numeric(1, 0.0001, 3600, 's') }
const controlled = {
  potential_reference: choice('reference_electrode', 'open_circuit'),
  current_range: numeric(1, 0, undefined, 'A'), current_autorange: flag(true),
}
const repeatable = { cycles: integer(1, 1, 100000) }
const sweep = {
  ...controlled, initial_potential: numeric(0, undefined, undefined, 'V'), final_potential: numeric(0, undefined, undefined, 'V'),
  scan_rate: numeric(0.01, 1e-6, 1000, 'V/s'), step_size: numeric(0.001, 1e-6, 1, 'V'),
}
const stepDurations = {
  pre_step_duration: numeric(0, 0, undefined, 's'), step1_duration: numeric(10, 0, undefined, 's'), step2_duration: numeric(0, 0, undefined, 's'),
}
export const fallbackTechniqueSchemas: TechniqueSchemas = {
  OCV: { ...sampled, record_delta_potential: numeric(0, 0, undefined, 'V'), duration: numeric(60, 0, 1e6, 's'),
    stability_threshold: numeric(0, 0, undefined, 'V/s'), stability_enable: flag(false) },
  CA: { ...sampled, ...controlled, ...repeatable, ...stepDurations, record_delta_current: numeric(0, 0, undefined, 'A'),
    pre_step_potential: numeric(0, undefined, undefined, 'V'), step1_potential: numeric(0, undefined, undefined, 'V'),
    step2_potential: numeric(0, undefined, undefined, 'V'), current_limit: numeric(0, 0, undefined, 'A'), current_limit_enable: flag(false) },
  CP: { ...sampled, ...controlled, ...repeatable, ...stepDurations, record_delta_potential: numeric(0, 0, undefined, 'V'),
    pre_step_current: numeric(0, undefined, undefined, 'A'), step1_current: numeric(0, undefined, undefined, 'A'),
    step2_current: numeric(0, undefined, undefined, 'A'), potential_limit_low: numeric(-10, undefined, undefined, 'V'),
    potential_limit_high: numeric(10, undefined, undefined, 'V'), potential_limit_enable: flag(false) },
  CV: { ...sweep, ...repeatable, upper_vertex_potential: numeric(0, undefined, undefined, 'V'),
    lower_vertex_potential: numeric(0, undefined, undefined, 'V'), initial_scan_direction: choice('positive', 'negative') },
  EIS: { ...sampled, ...controlled, equilibration_duration: numeric(1, 0, undefined, 's'),
    frequency_start: numeric(1e5, 1e-6, 1e7, 'Hz'), frequency_end: numeric(0.1, 1e-6, 1e7, 'Hz'),
    points_per_decade: integer(10, 1, 1000), ac_amplitude: numeric(0.01, 0, undefined, 'V'), dc_potential: numeric(0, undefined, undefined, 'V') },
  LSV: sweep,
}

interface QueueSchema {
  $defs?: Record<string, QueueSchema>
  $ref?: string
  oneOf?: QueueSchema[]
  properties?: Record<string, QueueSchema>
  const?: unknown
}

export async function fetchTechniqueSchemas(device: string, info: DeviceInfo | undefined): Promise<TechniqueSchemas | null> {
  const command = info?.commands?.find((name) => name === '_get_schema' || name === 'get_schema')
  const module = info?.module_name ?? info?.original_name
  if (!command || !module) return null
  const addr = await resolveDeviceAddr(device)
  if (!addr) return null
  const target = `${module}:${command}`
  const reply = await api.sendRawRequest(addr, `do ${target}`)
  const [, specifier, payload] = /^done\s+(\S+)\s+(.+)$/s.exec(reply.response?.trim() ?? '') ?? []
  if (specifier !== target || !payload) return null
  const [document] = JSON.parse(payload)
  const schema: QueueSchema = typeof document === 'string' ? JSON.parse(document) : document
  if (!schema) return null
  const resolve = (entry?: QueueSchema) => entry?.$ref ? schema.$defs?.[entry.$ref.split('/').pop() ?? ''] : entry
  const schemas = Object.fromEntries((schema.oneOf ?? [schema]).flatMap((entry) => {
    const item = resolve(entry)?.properties
    const name = item?.technique?.const
    const fields = resolve(item?.parameters)?.properties
    return typeof name === 'string' && fields ? [[name, fields as TechniqueFields]] : []
  }))
  return Object.keys(schemas).length ? schemas : null
}
