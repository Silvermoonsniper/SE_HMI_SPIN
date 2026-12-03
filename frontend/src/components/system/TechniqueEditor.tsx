import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useAppStore } from '../../store/appStore'
import { fetchAndMergeLatestValuesOnce } from './deviceUtils'
import { changeTechnique, techniqueActionSupported, type TechniqueRow } from './waferMeasurement'
import { TechniqueParameterFields, techniqueFieldValue, techniqueParameterDraft, techniqueParameterPatch } from './TechniqueParameterFields'

interface Props {
  device: string
  technique: TechniqueRow
  onClose: () => void
  onSaved: () => void
}

export function TechniqueEditor({ device, technique, onClose, onSaved }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const info = useAppStore((s) => s.deviceParams?.[device])
  const parameters = technique.parameters ?? {}
  const [draft, setDraft] = useState(() => techniqueParameterDraft(parameters))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const supported = techniqueActionSupported(info, 'edit')
  const modified = Object.entries(parameters).some(([key, value]) => draft[key] !== techniqueFieldValue(value))

  useEffect(() => {
    const dialog = ref.current
    const trigger = document.activeElement as HTMLElement | null
    dialog?.showModal()
    dialog?.querySelector<HTMLElement>('input, textarea, select')?.focus()
    return () => { dialog?.close(); if (trigger?.isConnected) trigger.focus() }
  }, [])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!supported || saving || !modified) return
    setError('')
    let patch: Record<string, unknown>
    try {
      patch = techniqueParameterPatch(parameters, draft)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return
    }
    setSaving(true)
    try {
      await changeTechnique(device, info, technique, patch)
      void fetchAndMergeLatestValuesOnce().catch(() => undefined)
      onSaved()
    } catch (err) {
      setError(`Could not apply technique parameters: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  return createPortal(<dialog ref={ref} className="wafer-technique-editor" aria-labelledby="technique-editor-title"
    onCancel={(event) => { event.preventDefault(); if (!saving) onClose() }}
    onClick={(event) => { if (event.target === event.currentTarget && !saving) onClose() }}>
    <form onSubmit={(event) => void submit(event)}>
      <header><h3 id="technique-editor-title">Edit technique {technique.number} · {technique.name}</h3>
        <p>{device} · Queue position {technique.queueIndex}</p></header>
      <div className="wafer-technique-editor-fields">
        {!supported && <p role="alert">Technique editing is unavailable on this potentiostat.</p>}
        {!Object.keys(parameters).length && <p>No editable parameters are available for this technique.</p>}
        <TechniqueParameterFields parameters={parameters} draft={draft} disabled={saving || !supported} onChange={setDraft} />
        {error && <p className="wafer-technique-editor-error" role="alert">{error}</p>}
      </div>
      <footer><button type="button" disabled={saving} onClick={onClose}>Cancel</button>
        <button type="submit" disabled={saving || !supported || !modified}>{saving ? 'Saving…' : 'Save parameters'}</button></footer>
    </form>
  </dialog>, document.body)
}
