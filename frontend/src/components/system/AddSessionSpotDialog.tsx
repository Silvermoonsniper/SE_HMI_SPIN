import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import type { WaferMeasurementSession } from '../../api/types'
import { useAppStore } from '../../store/appStore'
import { techniqueRows } from './waferMeasurement'
import { spotFlowError } from './waferSessionUpload'
import { TechniqueDetails } from './TechniqueDetails'
import { TechniqueParameterFields, techniqueParameterDraft, techniqueParameterPatch, type TechniqueFieldRule } from './TechniqueParameterFields'
import { fallbackTechniqueSchemas, fetchTechniqueSchemas } from './spotTechniqueSchemas'

interface Props {
  preview: WaferMeasurementSession
  existing: boolean
  editCoordinates: boolean
  potentiostatDevice: string
  names: string[]
  onClose: () => void
  onSave: (session: WaferMeasurementSession) => Promise<void>
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 })

interface SpotTechnique {
  key: number
  id?: string
  name: string
  parameters: Record<string, unknown>
}

interface TechniqueDraft {
  key: number | null
  name: string
  parameters: Record<string, unknown>
  fields: Record<string, string>
  rules: Record<string, TechniqueFieldRule>
}

export function AddSessionSpotDialog({ preview, existing, editCoordinates, potentiostatDevice, names, onClose, onSave }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const draftFields = useRef<HTMLFieldSetElement>(null)
  const [name, setName] = useState(preview.spotLabel)
  const usePreviewFlows = preview.flowUnit?.trim().toLowerCase() === 'ml/min'
  const initialArgon = usePreviewFlows ? String(preview.argonFlow ?? '') : ''
  const initialNitrogen = usePreviewFlows ? String(preview.nitrogenFlow ?? '') : ''
  const [argon, setArgon] = useState(initialArgon)
  const [nitrogen, setNitrogen] = useState(initialNitrogen)
  const [coordinates, setCoordinates] = useState(() => {
    const point = preview.coordinatesMm
    return { x: String(point?.x ?? ''), y: String(point?.y ?? ''), z: String(point?.z ?? '') }
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [techniques, setTechniques] = useState<SpotTechnique[]>(() => techniqueRows(preview.techniqueConfig)
    .map(({ id, name, parameters }, key) => ({ key, id: existing ? id : undefined, name, parameters: parameters ?? {} })))
  const nextTechniqueKey = useRef(techniques.length)
  const [changedTechniques, setChangedTechniques] = useState(false)
  const [draft, setDraft] = useState<TechniqueDraft | null>(null)
  const [draftError, setDraftError] = useState('')
  const info = useAppStore((s) => s.deviceParams?.[potentiostatDevice])
  const [deviceSchemas, setDeviceSchemas] = useState<typeof fallbackTechniqueSchemas | null>()
  const loadingSchema = deviceSchemas === undefined && info?.commands?.some((name) => name === '_get_schema' || name === 'get_schema')
  const schemas = deviceSchemas ?? fallbackTechniqueSchemas
  const techniqueConfig = { techniques: techniques.map(({ id, name, parameters }) => ({ ...(id ? { id } : {}), name, parameters })) }
  const techniqueDetails = techniqueRows(techniqueConfig)
  const techniqueNames = Object.keys(schemas)
  const spotLabel = name.trim()
  const changedName = spotLabel !== preview.spotLabel.trim()
  const changedCoordinates = editCoordinates && (['x', 'y', 'z'] as const).some((axis) =>
    coordinates[axis] !== String(preview.coordinatesMm?.[axis] ?? ''))
  const coordinate = (value: number | undefined) => value === undefined ? '—' : number.format(value)
  const changedFlows = argon !== initialArgon || nitrogen !== initialNitrogen
  const canSave = !existing || changedTechniques || changedName || changedCoordinates || changedFlows

  useEffect(() => {
    const dialog = ref.current
    const trigger = document.activeElement as HTMLElement | null
    dialog?.showModal()
    dialog?.querySelector<HTMLInputElement>('input')?.select()
    return () => { dialog?.close(); if (trigger?.isConnected) trigger.focus() }
  }, [])

  useEffect(() => {
    let active = true
    setDeviceSchemas(undefined)
    void fetchTechniqueSchemas(potentiostatDevice, info).catch(() => null).then((schema) => {
      if (active) setDeviceSchemas(schema)
    })
    return () => { active = false }
  }, [info, potentiostatDevice])

  useEffect(() => { draftFields.current?.querySelector<HTMLElement>('input, select, textarea')?.focus() }, [draft?.key])

  const editTechnique = (technique?: SpotTechnique, selectedName = techniqueNames[0]) => {
    const name = technique?.name ?? selectedName
    const rules = schemas[name] ?? fallbackTechniqueSchemas[name] ?? {}
    const defaults = Object.fromEntries(Object.entries(rules).map(([field, rule]) => [field, rule.default]))
    const parameters = { ...defaults, ...technique?.parameters }
    setDraftError('')
    setDraft({ key: technique?.key ?? null, name, parameters, fields: techniqueParameterDraft(parameters), rules })
  }

  const applyTechnique = () => {
    if (!draft) return
    try {
      const original = techniques.find((entry) => entry.key === draft.key)
      const parameters = { ...(original?.parameters ?? draft.parameters), ...techniqueParameterPatch(draft.parameters, draft.fields, draft.rules) }
      if (Object.values(parameters).some((value) => value === undefined)) throw new Error('Fill in the technique parameters.')
      const key = draft.key ?? nextTechniqueKey.current++
      const technique = { key, id: original?.id, name: draft.name, parameters }
      setTechniques((current) => draft.key === null ? [...current, technique]
        : current.map((entry) => entry.key === key ? technique : entry))
      setChangedTechniques(true)
      setDraft(null)
    } catch (err) { setDraftError(err instanceof Error ? err.message : String(err)) }
  }

  const moveTechnique = (index: number, step: number) => {
    const destination = index + step
    if (destination < 0 || destination >= techniques.length) return
    const next = [...techniques]
    const [technique] = next.splice(index, 1)
    next.splice(destination, 0, technique)
    setTechniques(next)
    setChangedTechniques(true)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    if (draft) { applyTechnique(); return }
    if (!canSave) return
    if (changedFlows) {
      if (!argon || !nitrogen) { setError('Enter both Argon and N₂ flows in ml/min.'); return }
      const flowError = spotFlowError(Number(argon), Number(nitrogen))
      if (flowError) { setError(flowError); return }
    }
    if (!spotLabel) { setError('Enter a spot name.'); return }
    if ((!existing || changedName) && names.some((current) => current.trim().toLowerCase() === spotLabel.toLowerCase())) {
      setError('This wafer already has a session spot with that name. Choose another name.')
      return
    }
    let coordinatesMm = preview.coordinatesMm
    if (editCoordinates) {
      if (Object.values(coordinates).some((value) => !value.trim() || !Number.isFinite(Number(value)))) {
        setError('Enter finite X, Y, and Z coordinates.'); return
      }
      coordinatesMm = { x: Number(coordinates.x), y: Number(coordinates.y), z: Number(coordinates.z) }
    }
    setSaving(true)
    setError('')
    try {
      await onSave({
        ...preview, spotLabel, coordinatesMm, techniqueConfig: changedTechniques ? techniqueConfig : preview.techniqueConfig,
        ...(changedFlows && { argonFlow: Number(argon), nitrogenFlow: Number(nitrogen), flowUnit: 'ml/min', flowSource: 'spot' }),
      })
    }
    catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setSaving(false) }
  }

  return createPortal(<dialog ref={ref} className="wafer-technique-editor wafer-add-spot-dialog" aria-labelledby="add-session-spot-title"
    onCancel={(event) => { event.preventDefault(); if (draft) setDraft(null); else if (!saving) onClose() }}
    onClick={(event) => { if (event.target === event.currentTarget && !saving) onClose() }}>
    <form onSubmit={(event) => void submit(event)}>
      <header><h3 id="add-session-spot-title">{existing ? 'Edit measurement session spot' : 'Add spot to measurement session'}</h3><p>{preview.waferId}</p></header>
      <div className="wafer-technique-editor-fields">
        <label><span>Spot name</span><input aria-label="Spot name" value={name} required maxLength={100} disabled={saving} onChange={(event) => setName(event.target.value)} /></label>
        {editCoordinates && (['x', 'y', 'z'] as const).map((axis) => <label key={axis}>
          <span>{axis.toUpperCase()} (mm)</span>
          <input type="number" step="any" required aria-label={`Spot ${axis.toUpperCase()} (mm)`} value={coordinates[axis]} disabled={saving}
            onChange={(event) => setCoordinates({ ...coordinates, [axis]: event.target.value })} />
        </label>)}
        {!editCoordinates && <dl className="wafer-spot-preview">
          <div><dt>X (mm)</dt><dd><output aria-label="Spot X (mm)">{coordinate(preview.coordinatesMm?.x)}</output></dd></div>
          <div><dt>Y (mm)</dt><dd><output aria-label="Spot Y (mm)">{coordinate(preview.coordinatesMm?.y)}</output></dd></div>
          {preview.coordinatesMm?.z !== undefined && <div><dt>Z (mm)</dt><dd><output aria-label="Spot Z (mm)">
            {coordinate(preview.coordinatesMm.z)}</output></dd></div>}
        </dl>}
        <fieldset className="wafer-draft-fields" disabled={saving}>
          <legend>Gas flows for this spot</legend>
          <label><span>Argon flow (ml/min)</span>
            <input type="number" step="any" min="0" value={argon} placeholder="Enter flow"
              onChange={(event) => { setArgon(event.target.value); setError('') }} />
          </label>
          <label><span>N₂ flow (ml/min)</span>
            <input type="number" step="any" min="0" value={nitrogen} placeholder="Enter flow"
              onChange={(event) => { setNitrogen(event.target.value); setError('') }} />
          </label>
          <small>Edited flows are saved with the layout and applied when Bluesky runs this spot.</small>
        </fieldset>
        <div className="wafer-draft-heading">
          <h4>Technique settings</h4>
          <button type="button" disabled={saving || !!draft || loadingSchema} onClick={() => editTechnique()}>Add technique</button>
        </div>
        {techniques.length ? <ol className="wafer-preview-techniques" aria-label="Spot techniques">{techniques.map((technique, index) => <li key={technique.key}>
          <span>{index + 1} · {technique.name}</span>
          <div className="wafer-technique-actions">
            <TechniqueDetails technique={techniqueDetails[index]} />
            <button type="button" aria-label={`Edit technique ${index + 1} ${technique.name}`} disabled={saving || !!draft} onClick={() => editTechnique(technique)}>Edit</button>
            <button type="button" aria-label={`Move technique ${index + 1} ${technique.name} up`} title="Move up"
              disabled={saving || !!draft || index === 0} onClick={() => moveTechnique(index, -1)}>↑</button>
            <button type="button" aria-label={`Move technique ${index + 1} ${technique.name} down`} title="Move down"
              disabled={saving || !!draft || index === techniques.length - 1} onClick={() => moveTechnique(index, 1)}>↓</button>
            <button type="button" aria-label={`Remove technique ${index + 1} ${technique.name}`} disabled={saving || !!draft}
              onClick={() => { setTechniques((current) => current.filter((entry) => entry.key !== technique.key)); setChangedTechniques(true) }}>Remove</button>
          </div>
        </li>)}</ol> : !draft && <p>No techniques in this spot.</p>}
        {draft && <fieldset ref={draftFields} className="wafer-draft-fields">
          <legend>{draft.key === null ? 'New technique' : `Edit ${draft.name}`}</legend>
          {draft.key === null && <label><span>Technique name</span><select value={draft.name}
            onChange={(event) => editTechnique(undefined, event.target.value)}>
            {[...new Set([...techniqueNames, draft.name])].map((name) => <option key={name} value={name}>{name}</option>)}
          </select></label>}
          <TechniqueParameterFields parameters={draft.parameters} draft={draft.fields} rules={draft.rules}
            onChange={(fields) => setDraft({ ...draft, fields })} />
          {draftError && <p role="alert" className="wafer-technique-editor-error">{draftError}</p>}
          <div className="wafer-draft-actions">
            <button type="button" onClick={() => setDraft(null)}>Cancel technique</button>
            <button type="button" className="wafer-draft-apply" onClick={applyTechnique}>{draft.key === null ? 'Add to sequence' : 'Apply changes'}</button>
          </div>
        </fieldset>}
        <p className="wafer-session-caption">{preview.positionSource === 'storage'
          ? 'Spot names, positions and techniques are saved to the sample changer.'
          : 'Coordinates are relative to the wafer centre on the schematic map.'}</p>
        {error && <p className="wafer-technique-editor-error" role="alert">{error}</p>}
      </div>
      <footer><button type="button" disabled={saving} onClick={onClose}>Cancel</button>
        <button type="submit" disabled={saving || !!draft || !canSave}>
          {saving ? 'Saving…' : existing ? 'Save changes' : 'Add to measurement session'}</button></footer>
    </form>
  </dialog>, document.body)
}
