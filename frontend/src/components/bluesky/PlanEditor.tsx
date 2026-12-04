import { useId, useState } from 'react'
import { blueskyApi, type PlanDescription, type PlanItem, type PlanParameter, type Values } from '../../api/bluesky'

export const pretty = (value: unknown) => JSON.stringify(value, null, 2)

export function readObject(value: string, name: string): Values {
  const parsed: unknown = JSON.parse(value)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${name} must be a JSON object.`)
  return parsed as Values
}

export function clonePlan(item: PlanItem): PlanItem {
  return { name: item.name, item_type: item.item_type, args: item.args, kwargs: item.kwargs, meta: item.meta }
}

function parameterValues(item: PlanItem | null, params: PlanParameter[]): Record<string, string> {
  const args = [...(item?.args || [])]
  const kwargs = { ...item?.kwargs }
  const result: Record<string, string> = {}
  for (const param of params) {
    let value: unknown
    if (param.kind.value === 2) value = args.splice(0)
    else if (param.kind.value === 4) value = kwargs
    else if (param.name in kwargs) {
      value = kwargs[param.name]
      delete kwargs[param.name]
    } else if (param.kind.value <= 1) value = args.shift()
    if (value !== undefined) result[param.name] = typeof value === 'string' && isString(param) ? value : pretty(value)
  }
  return result
}

function isString(parameter: PlanParameter) {
  const annotation = parameter.annotation
  return annotation?.type === 'str' || (choices(parameter).length > 0 && !isList(parameter))
}

function isList(parameter: PlanParameter) {
  return /(?:list|tuple|sequence|iterable|collection)\[/i.test(parameter.annotation?.type || '') || parameter.kind.value === 2
}

function choices(parameter: PlanParameter) {
  const annotation = parameter.annotation
  return [...new Set([annotation?.enums, annotation?.devices, annotation?.plans]
    .flatMap((group) => Object.values(group || {}).flat()))]
}

function parseParameter(param: PlanParameter, input: string) {
  if (isString(param)) return input
  try {
    return JSON.parse(input) as unknown
  } catch {
    if (!param.annotation || /\bstr\b/.test(param.annotation.type || '')) return input
    throw new Error(`Enter a valid value for ${param.name}.`)
  }
}

function assemble(params: PlanParameter[], fields: Record<string, string>) {
  const args: unknown[] = []
  const kwargs: Values = {}
  const hasVarargs = params.some((param) => param.kind.value === 2 && fields[param.name] && fields[param.name] !== '[]')
  const positional = params.filter((param) => param.kind.value === 0 || (hasVarargs && param.kind.value === 1))
  const lastPositional = positional.reduce((last, param, index) => hasVarargs || fields[param.name] ? index : last, -1)
  for (const param of params) {
    const kind = param.kind.value
    const text = fields[param.name] || ''
    const position = positional.indexOf(param)
    if (position >= 0) {
      if (text !== '') args.push(parseParameter(param, text))
      else if (position <= lastPositional && 'default_value' in param) args.push(param.default_value)
      else if (position <= lastPositional || param.default === undefined) throw new Error(`Enter ${param.name}.`)
    } else if (kind === 2 && text) {
      const values = parseParameter(param, text)
      if (!Array.isArray(values)) throw new Error(`${param.name} must be a JSON array.`)
      args.push(...values)
    } else if (kind === 4 && text) {
      Object.assign(kwargs, readObject(text, param.name))
    } else if (kind !== 2 && kind !== 4) {
      if (text !== '') kwargs[param.name] = parseParameter(param, text)
      else if (param.default === undefined && param.name !== 'md') throw new Error(`Enter ${param.name}.`)
    }
  }
  return { args, kwargs }
}

function ParameterInput({ parameter, text, onChange, devices }: {
  parameter: PlanParameter; text: string; onChange: (value: string) => void; devices: string[]
}) {
  const id = useId()
  const explicit = choices(parameter)
  const deviceParameter = /detectors?|motors?|devices?/.test(parameter.name)
  const options = explicit.length ? explicit : deviceParameter ? devices : []
  const boolean = parameter.annotation?.type === 'bool' || ['True', 'False'].includes(parameter.default || '')
  const list = isList(parameter) || ['detectors', 'devices', 'motors'].includes(parameter.name)
  let input
  if (parameter.annotation?.type?.includes('__PLAN__') && list) {
    input = <BatchParameter id={id} text={text} onChange={onChange} />
  } else if (list && /tuple\[/i.test(parameter.annotation?.type || '') && deviceParameter) {
    input = <MotorParameter id={id} text={text} onChange={onChange} devices={devices} />
  } else if (list && options.length) {
    let selected: string[] = []
    try {
      const value: unknown = JSON.parse(text)
      if (Array.isArray(value)) selected = value.filter((item): item is string => typeof item === 'string')
    } catch { /* The JSON input below preserves custom values. */ }
    input = <>
      <select aria-label={`Choose ${parameter.name}`} multiple value={selected} size={Math.min(4, options.length)}
        onChange={(event) => onChange(JSON.stringify(Array.from(event.target.selectedOptions, (option) => option.value)))}>
        {options.map((option) => <option key={option}>{option}</option>)}
      </select>
      <input id={id} value={text} onChange={(event) => onChange(event.target.value)} placeholder={parameter.default || 'JSON array'} />
    </>
  } else if (boolean) {
    input = <select id={id} value={text} onChange={(event) => onChange(event.target.value)}>
      <option value="">{parameter.default === undefined ? 'Select…' : `Default (${parameter.default})`}</option>
      <option value="true">True</option><option value="false">False</option>
    </select>
  } else if (explicit.length && !list) {
    input = <><input id={id} list={`${id}-options`} value={text} onChange={(event) => onChange(event.target.value)} placeholder={parameter.default} />
      <datalist id={`${id}-options`}>{explicit.map((option) => <option key={option} value={option} />)}</datalist></>
  } else {
    input = <input id={id} value={text} onChange={(event) => onChange(event.target.value)}
      placeholder={parameter.default ?? (list ? 'JSON array' : parameter.annotation?.type || '')} />
  }
  return <div className="bs-field" title={parameter.description}>
    <label htmlFor={id}>{parameter.name}{parameter.default === undefined && parameter.kind.value !== 2 && parameter.kind.value !== 4 ? ' *' : ''}</label>
    {input}
    {parameter.min !== undefined || parameter.max !== undefined ? <small>{parameter.min ?? '−∞'} to {parameter.max ?? '∞'}</small> : null}
  </div>
}

function BatchParameter({ id, text, onChange }: { id: string; text: string; onChange: (value: string) => void }) {
  const [message, setMessage] = useState('')
  return <>
    <input aria-label="Select batch for plan parameter" type="file" accept=".csv,text/csv" onChange={async (event) => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (!file) return
      try {
        if (file.size > 1_000_000) throw new Error('The batch CSV must be smaller than 1 MB.')
        const batch = await blueskyApi.parseBatch(await file.text())
        onChange(pretty(batch.plan_arguments))
        setMessage(`${batch.items.length} plans loaded.`)
      } catch (reason) { setMessage((reason as Error).message) }
    }} />
    {message && <small role="status">{message}</small>}
    <textarea id={id} rows={4} value={text} onChange={(event) => onChange(event.target.value)} placeholder="Batch plan arguments" />
  </>
}

function MotorParameter({ id, text, onChange, devices }: { id: string; text: string; onChange: (value: string) => void; devices: string[] }) {
  const [device, setDevice] = useState('')
  const [argumentsText, setArgumentsText] = useState('')
  const [error, setError] = useState('')
  return <>
    <div className="bs-field">
      <select aria-label="Motor" value={device} onChange={(event) => setDevice(event.target.value)}>
        <option value="">Choose device…</option>{devices.map((key) => <option key={key}>{key}</option>)}
      </select>
      <input aria-label="Motor arguments" placeholder="Start, stop, points" value={argumentsText} onChange={(event) => setArgumentsText(event.target.value)} />
      <button type="button" disabled={!device} onClick={() => {
        try {
          const existing = text ? JSON.parse(text) : []
          if (!Array.isArray(existing)) throw new Error('Motor tuples must be a JSON array.')
          const values = JSON.parse(`[${argumentsText}]`)
          onChange(pretty([...existing, [device, ...values]]))
          setError('')
        } catch { setError('Use comma-separated JSON values for the motor arguments.') }
      }}>Add motor</button>
    </div>
    {error && <small className="bs-error" role="alert">{error}</small>}
    <textarea id={id} value={text} rows={3} onChange={(event) => onChange(event.target.value)} placeholder="Motor tuples" />
  </>
}

interface PlanEditorProps {
  plans: Record<string, PlanDescription>
  devices: string[]
  item: PlanItem | null
  editing: boolean
  enabled: boolean
  canExecute: boolean
  custom: Values
  onSubmit: (action: string, item: PlanItem) => void
  onReset: () => void
}

export function PlanEditor({ plans, devices, item, editing, enabled, canExecute, custom, onSubmit, onReset }: PlanEditorProps) {
  const planId = useId()
  const [name, setName] = useState(item?.name || '')
  const params = plans[name]?.parameters || []
  const [fields, setFields] = useState(() => parameterValues(item, params))
  const [raw, setRaw] = useState(Boolean(item && !plans[item.name]))
  const [args, setArgs] = useState(pretty(item?.args || []))
  const [kwargs, setKwargs] = useState(pretty(item?.kwargs || {}))
  const [error, setError] = useState('')
  const available = Boolean(plans[name])

  function submit(action: string) {
    try {
      const values = raw ? { args: JSON.parse(args) as unknown, kwargs: readObject(kwargs, 'Keyword arguments') } : assemble(params, fields)
      if (!Array.isArray(values.args)) throw new Error('Positional arguments must be a JSON array.')
      if (Object.keys(custom).length && (params.some((param) => param.name === 'md') || 'md' in values.kwargs)) {
        values.kwargs.md = { ...(values.kwargs.md as Values), custom }
      }
      setError('')
      onSubmit(action, { ...clonePlan(item || { name }), name, args: values.args, kwargs: values.kwargs,
        ...(action === 'update' ? { item_uid: item?.item_uid } : {}) })
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return <section className="bs-panel" aria-label="Plan editor">
    <div className="bs-panel-head"><h3>{editing ? 'Edit queued plan' : 'Plan editor'}</h3>
      <button type="button" onClick={onReset}>New plan</button></div>
    <div className="bs-panel-body">
      <div className="bs-field">
        <label htmlFor={planId}>Plan</label>
        <select id={planId} value={name} onChange={(event) => { setName(event.target.value); setFields({}); setArgs('[]'); setKwargs('{}'); setError('') }}>
          <option value="">Select a plan…</option>
          {name && !available && <option value={name}>{name} (unavailable)</option>}
          {Object.keys(plans).sort().map((plan) => <option key={plan}>{plan}</option>)}
        </select>
      </div>
      {name && <>
        {plans[name]?.description && <details className="bs-details"><summary>Plan description</summary><p>{plans[name].description}</p></details>}
        <label className="bs-check"><input type="checkbox" checked={raw} onChange={(event) => {
          if (event.target.checked) {
            try { const current = assemble(params, fields); setArgs(pretty(current.args)); setKwargs(pretty(current.kwargs)) } catch { /* Keep the existing JSON draft. */ }
          } else {
            try {
              const positional: unknown = JSON.parse(args)
              if (!Array.isArray(positional)) throw new Error('Positional arguments must be a JSON array.')
              setFields(parameterValues({ name, args: positional, kwargs: readObject(kwargs, 'Keyword arguments') }, params))
              setError('')
            } catch (reason) { setError((reason as Error).message); return }
          }
          setRaw(event.target.checked)
        }} /> Edit arguments as JSON</label>
        {raw ? <>
          <label className="bs-field">Positional arguments<textarea value={args} onChange={(event) => setArgs(event.target.value)} rows={3} /></label>
          <label className="bs-field">Keyword arguments<textarea value={kwargs} onChange={(event) => setKwargs(event.target.value)} rows={5} /></label>
        </> : params.map((parameter) => <ParameterInput key={parameter.name} parameter={parameter}
          text={fields[parameter.name] || ''} devices={devices} onChange={(value) => setFields((previous) => ({ ...previous, [parameter.name]: value }))} />)}
      </>}
      {error && <p className="bs-error" role="alert">{error}</p>}
      <div className="bs-actions">
        {editing && <button className="bs-primary" disabled={!enabled || !available} onClick={() => submit('update')}>Save changes</button>}
        <button className={editing ? '' : 'bs-primary'} disabled={!enabled || !available} onClick={() => submit('add')}>Add to queue</button>
        <button disabled={!canExecute || !available} onClick={() => submit('execute')}>Run now</button>
      </div>
    </div>
  </section>
}
