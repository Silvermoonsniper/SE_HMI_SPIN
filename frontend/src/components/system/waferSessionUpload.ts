import type { PlanItem } from '../../api/bluesky'
import type { WaferMeasurementSession } from '../../api/types'
import { waferSpotProtocol, type ConfiguredWaferSpot } from './waferMeasurement'

export const SAMPLE_CHANGE_PLAN = 'ascend_sample_change'
export const POTENTIOSTAT_PLAN = 'ascend_run_potentiostat'
export const MAX_SESSION_SPOTS = 500

export interface SessionUploadSpot {
  id: string
  session: WaferMeasurementSession
  storage?: Pick<ConfiguredWaferSpot, 'position' | 'deviceLabel'>
}

export function spotFlowError(argon: number, nitrogen: number) {
  if (![argon, nitrogen].every((flow) => Number.isFinite(flow) && flow >= 0) || argon + nitrogen > 3000) {
    return 'Gas flows must be non-negative and total at most 3000 ml/min.'
  }
}

function prepareSpot({ id, session, storage }: SessionUploadSpot) {
  const { waferId, coordinatesMm, argonFlow, nitrogenFlow, flowUnit, spotLabel } = session
  const protocol = waferSpotProtocol(session.techniqueConfig)
  const preview = { id, session, storage, protocol }
  const blocked = (error: string) => ({ ...preview, error, measurement: null })
  if (!storage || !waferId || coordinatesMm?.z === undefined) {
    return blocked('Save this spot to the sample changer to give it a measurement position.')
  }
  if (!protocol) return blocked('Add a potentiostat technique to this spot.')
  if (argonFlow === null || nitrogenFlow === null || flowUnit?.trim().toLowerCase() !== 'ml/min') {
    return blocked('Argon and nitrogen flow settings are required in ml/min.')
  }
  const flowError = spotFlowError(argonFlow, nitrogenFlow)
  if (flowError) return blocked(flowError)

  return { ...preview, error: null, measurement: {
    waferId,
    position: storage.position,
    configuration: {
      coordinates: { ...coordinatesMm, z: coordinatesMm.z },
      measurement_protocol: protocol,
      ...(spotLabel !== storage.deviceLabel && { label: spotLabel }),
    },
    sampleChange: { measurement_id: storage.deviceLabel, argon_flow: argonFlow, n2_flow: nitrogenFlow },
  } }
}

export function prepareSessionUpload(spots: SessionUploadSpot[]) {
  const preview = spots.map(prepareSpot)
  const measurements = preview.flatMap((spot) => spot.measurement ? [spot.measurement] : [])
  if (measurements.length !== spots.length || spots.length > MAX_SESSION_SPOTS) return { preview, items: [] }

  // Both ASCEND plans use the same measurement IDs. The potentiostat plan
  // writes the entire storage configuration when it runs.
  const wafers = new Map<string, { measurement_positions: Record<string, (typeof measurements)[number]['configuration']> }>()
  for (const { waferId, position, configuration } of measurements) {
    const wafer = wafers.get(waferId) ?? { measurement_positions: {} }
    wafer.measurement_positions[position] = configuration
    wafers.set(waferId, wafer)
  }
  const waferConfiguration = JSON.stringify(Object.fromEntries(wafers))
  const items = measurements.flatMap<PlanItem>(({ sampleChange }) => [
    { name: SAMPLE_CHANGE_PLAN, item_type: 'plan', kwargs: sampleChange },
    { name: POTENTIOSTAT_PLAN, item_type: 'plan', kwargs: {
      wafer_configuration: waferConfiguration, measurement_id: sampleChange.measurement_id,
    } },
  ])
  return { preview, items }
}
