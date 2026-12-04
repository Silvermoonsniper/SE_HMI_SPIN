import { useEffect, useState } from 'react'
import { blueskyApi, type ExperimentData } from '../../api/bluesky'
import { appConfirm } from '../../store/dialogStore'

export function Experiments({ server, ready }: { server: string; ready: boolean }) {
  const [data, setData] = useState<ExperimentData>()
  const [experiment, setExperiment] = useState('')
  const [sample, setSample] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [opened, setOpened] = useState(false)

  useEffect(() => {
    if (!opened) return
    const controller = new AbortController()
    blueskyApi.experiments(server, controller.signal).then((result) => {
      setData(result)
      setExperiment(result.experiment || '')
      setSample(result.sample || '')
    }).catch((reason: Error) => { if (!controller.signal.aborted) setError(reason.message) })
    return () => controller.abort()
  }, [server, opened])

  async function save(create: boolean) {
    const exists = data?.projects[experiment]?.includes(sample)
    if (exists && !await appConfirm(`Use existing sample ${sample}? Its saved scan ID will be restored.`, 'Select sample')) return
    setBusy(true)
    setError('')
    try {
      const result = await blueskyApi.sample(server, experiment, sample, create && !exists)
      setData(result)
      setExperiment(result.experiment || '')
      setSample(result.sample || '')
    } catch (reason) { setError((reason as Error).message) }
    finally { setBusy(false) }
  }

  return <details className="bs-panel bs-metadata" onToggle={(event) => setOpened(event.currentTarget.open)}>
    <summary>Experiment and sample</summary>
    <div className="bs-panel-body">
      {data && <p className="bs-current-sample">Current sample <strong>{data.experiment || '—'} / {data.sample || '—'}</strong> · Scan {data.scan_id ?? '—'}</p>}
      <label className="bs-field">Experiment<input list="bs-experiment-list" value={experiment} onChange={(event) => { setExperiment(event.target.value); setSample('') }} /></label>
      <datalist id="bs-experiment-list">{Object.keys(data?.projects || {}).map((name) => <option key={name}>{name}</option>)}</datalist>
      <label className="bs-field">Sample<input list="bs-sample-list" value={sample} onChange={(event) => setSample(event.target.value)} /></label>
      <datalist id="bs-sample-list">{(data?.projects[experiment] || []).map((name) => <option key={name}>{name}</option>)}</datalist>
      {error && <p className="bs-error" role="alert">{error}</p>}
      <div className="bs-actions">
        <button disabled={!ready || busy || !data?.projects[experiment]?.includes(sample)} onClick={() => void save(false)}>Use existing sample</button>
        <button disabled={!ready || busy || !experiment.trim() || !sample.trim()} onClick={() => void save(true)}>Create or select sample</button>
      </div>
    </div>
  </details>
}
