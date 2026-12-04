import { useRef, useState } from 'react'
import { blueskyApi, type PlanItem, type QueueState, type Values } from '../../api/bluesky'
import { appConfirm } from '../../store/dialogStore'
import { clonePlan, pretty, readObject } from './PlanEditor'

export type QueueAction = (action: string, data?: object) => Promise<boolean>
type LoadPlan = (item: PlanItem, editing: boolean) => void

function uidOf(item: PlanItem, index: number) {
  return item.item_uid || `row-${index}`
}

function parameters(item: PlanItem) {
  return [...(item.args || []).map((argument) => JSON.stringify(argument)),
    ...Object.entries(item.kwargs || {}).map(([name, value]) => `${name}=${JSON.stringify(value)}`)].join(', ')
}

function PlanTable({ items, selection, setSelection, onLoad, history = false, onMove }: {
  items: PlanItem[]; selection: string[]; setSelection: (uids: string[]) => void
  onLoad: (item: PlanItem) => void; history?: boolean; onMove?: (uids: string[], destination: string) => void
}) {
  const lastClicked = useRef<number | null>(null)
  const dragged = useRef<string[]>([])
  const selected = new Set(selection)
  function select(index: number, checked: boolean, extend: boolean) {
    const indices = extend && lastClicked.current !== null ? [index, lastClicked.current].sort((a, b) => a - b) : [index, index]
    for (let row = indices[0]; row <= indices[1]; row++) {
      if (items[row]) {
        const uid = uidOf(items[row], row)
        if (checked) selected.add(uid)
        else selected.delete(uid)
      }
    }
    lastClicked.current = index
    setSelection([...selected])
  }
  return <div className="bs-table-scroll">
    <table className="bs-table">
      <thead><tr><th scope="col"><input type="checkbox" aria-label={`Select all ${history ? 'history' : 'queue'} items`}
        checked={items.length > 0 && items.every((item, index) => selected.has(uidOf(item, index)))}
        onChange={(event) => setSelection(event.target.checked ? items.map(uidOf) : [])} /></th>
        <th scope="col">Name</th>{history && <th scope="col">Status</th>}
        <th scope="col">Parameters</th><th scope="col">Group</th><th scope="col">Batch</th></tr></thead>
      <tbody>{items.map((item, index) => {
        const uid = uidOf(item, index)
        const details = parameters(item)
        const batch = (item.kwargs?.md as Values | undefined)?.batch_id
        return <tr key={`${uid}-${index}`} data-selected={selected.has(uid)}
          draggable={Boolean(onMove && item.item_uid)}
          onDragStart={(event) => { dragged.current = selected.has(uid) ? selection : [uid]; event.dataTransfer.setData('text/plain', uid); event.dataTransfer.effectAllowed = 'move' }}
          onDragEnd={() => { dragged.current = [] }}
          onDragOver={(event) => { if (onMove && dragged.current.length && !dragged.current.includes(uid)) event.preventDefault() }}
          onDrop={(event) => {
            if (!onMove || !dragged.current.length || dragged.current.includes(uid)) return
            event.preventDefault()
            onMove(dragged.current, uid)
            dragged.current = []
          }}
          onDoubleClick={() => onLoad(item)}>
          <td><input type="checkbox" aria-label={`Select ${history ? 'history' : 'queued'} ${item.name} ${index + 1}`} checked={selected.has(uid)}
            onChange={(event) => select(index, event.target.checked, Boolean((event.nativeEvent as MouseEvent).shiftKey))} /></td>
          <td><button type="button" className="bs-text-button" onClick={() => onLoad(item)}>{item.name}</button></td>
          {history && <td><span className={`bs-result ${item.result?.exit_status === 'failed' ? 'bs-error' : ''}`}>{item.result?.exit_status || '—'}</span></td>}
          <td className="bs-ellipsis" title={details}>{details || '—'}</td><td>{item.user_group || '—'}</td>
          <td title={typeof batch === 'string' ? batch : undefined}>{batch == null ? '—' : String(batch).slice(0, 8)}</td>
        </tr>
      })}</tbody>
    </table>
    {!items.length && <p className="bs-empty">{history ? 'No plans in history.' : 'The plan queue is empty.'}</p>}
  </div>
}

async function downloadBatch(items: PlanItem[]) {
  const file = await blueskyApi.exportBatch(items)
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = 'bluesky-batch.csv'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function QueueBoard({ snapshot, writable, onAction, onLoad, custom, onError }: {
  snapshot: QueueState; writable: boolean; onAction: QueueAction; onLoad: LoadPlan
  custom: Values; onError: (message: string) => void
}) {
  const [queueSelection, setQueueSelection] = useState<string[]>([])
  const [historySelection, setHistorySelection] = useState<string[]>([])
  const file = useRef<HTMLInputElement>(null)
  const queue = snapshot.queue.filter((item, index) => queueSelection.includes(uidOf(item, index)))
  const history = snapshot.history.filter((item, index) => historySelection.includes(uidOf(item, index)))
  const selectedUids = queue.flatMap((item) => item.item_uid ? [item.item_uid] : [])
  const selectedPlan = queue.length === 1 ? queue[0] : null
  const disallowed = [...new Set(snapshot.queue.filter((item) => item.item_type !== 'instruction' && !(item.name in snapshot.plans)).map((item) => item.name))]
  const canEdit = selectedPlan && selectedPlan.name in snapshot.plans
  const selectedHistory = history.length === 1 ? history[0] : null
  const first = snapshot.queue.indexOf(queue[0])
  const last = snapshot.queue.indexOf(queue[queue.length - 1])
  const before = snapshot.queue[first - 1]?.item_uid
  const after = snapshot.queue[last + 1]?.item_uid
  const editingEnabled = writable && Boolean(canEdit)

  function move(uids: string[], destination: string, afterDestination = false) {
    if (writable) void onAction('move', { uids, destination, after: afterDestination })
  }

  function applyCustom(item: PlanItem): PlanItem {
    const clean = clonePlan(item)
    if (!Object.keys(custom).length || !clean.kwargs?.md || typeof clean.kwargs.md !== 'object') return clean
    return { ...clean, kwargs: { ...clean.kwargs, md: { ...(clean.kwargs.md as Values), custom } } }
  }

  async function importFile(input: File) {
    try {
      if (input.size > 1_000_000) throw new Error('The batch CSV must be smaller than 1 MB.')
      const { items } = await blueskyApi.parseBatch(await input.text())
      if (await appConfirm(`Add ${items.length} plans from ${input.name} to the queue?`, 'Load batch')) {
        await onAction('add_batch', { items: items.map(applyCustom) })
      }
    } catch (error) { onError((error as Error).message) }
  }

  async function confirm(action: string, message: string, data?: object) {
    if (await appConfirm(message, 'Bluesky')) await onAction(action, data)
  }

  return <div className="bs-boards">
    <section className="bs-panel" aria-label="Plan queue">
      <div className="bs-panel-head"><h3>Plan queue <span>{snapshot.queue.length}</span></h3>
        <label className="bs-check"><input type="checkbox" disabled={!writable} checked={Boolean(snapshot.status.plan_queue_mode?.loop)}
          onChange={(event) => void onAction('loop', { enabled: event.target.checked })} /> Loop</label></div>
      <div className="bs-actions bs-table-actions">
        <button disabled={!editingEnabled} onClick={() => onLoad(selectedPlan!, true)}>Edit selected</button>
        <button disabled={!writable || !queue.length || queue.some((item) => !(item.name in snapshot.plans))}
          onClick={() => void onAction('add_batch', { items: queue.map(applyCustom) })}>Clone</button>
        <button disabled={!writable || !before || !selectedUids.length} onClick={() => move(selectedUids, before!)}>Move up</button>
        <button disabled={!writable || !after || !selectedUids.length} onClick={() => move(selectedUids, after!, true)}>Move down</button>
        <button disabled={!writable || !selectedUids.length} onClick={() => void confirm('remove', `Remove ${selectedUids.length} selected plans?`, { uids: selectedUids })}>Remove</button>
        <button disabled={!writable || !snapshot.queue.length} onClick={() => void confirm('clear_queue', 'Remove all waiting plans from the queue?')}>Clear queue</button>
      </div>
      {disallowed.length > 0 && <p className="bs-warning">Plans unavailable to this group: {disallowed.join(', ')}</p>}
      <PlanTable items={snapshot.queue} selection={queueSelection} setSelection={setQueueSelection} onLoad={(item) => onLoad(item, true)}
        onMove={writable ? move : undefined} />
      <div className="bs-actions bs-table-actions">
        <input ref={file} type="file" accept=".csv,text/csv" hidden onChange={(event) => {
          const selected = event.target.files?.[0]; event.target.value = ''; if (selected) void importFile(selected)
        }} />
        <button disabled={!writable} onClick={() => file.current?.click()}>Load batch CSV</button>
        <button disabled={!queue.some((item) => item.item_type !== 'instruction')}
          onClick={() => void downloadBatch(queue).catch((error: Error) => onError(error.message))}>Save selected as CSV</button>
      </div>
    </section>
    <section className="bs-panel" aria-label="Plan history">
      <div className="bs-panel-head"><h3>Plan history <span>{snapshot.history.length}</span></h3></div>
      <div className="bs-actions bs-table-actions">
        <button disabled={!selectedHistory} onClick={() => onLoad(selectedHistory!, false)}>Edit as new plan</button>
        <button disabled={!writable || !history.length || history.some((item) => !(item.name in snapshot.plans))}
          onClick={() => void onAction('add_batch', { items: history.map(applyCustom) })}>Copy to queue</button>
        <button disabled={!writable || !snapshot.history.length} onClick={() => void confirm('clear_history', 'Clear all plan history?')}>Clear history</button>
      </div>
      <PlanTable items={snapshot.history} history selection={historySelection} setSelection={setHistorySelection} onLoad={(item) => onLoad(item, false)} />
      {selectedHistory?.result && <details className="bs-run-details"><summary>Selected plan result</summary><pre>{pretty(selectedHistory.result)}</pre></details>}
    </section>
  </div>
}

export function CustomMetadata({ custom, enabled, onChange, onAction }: {
  custom: Values; enabled: boolean; onChange: (custom: Values) => void; onAction: QueueAction
}) {
  const [text, setText] = useState(pretty(custom))
  const [error, setError] = useState('')
  return <details className="bs-panel bs-metadata">
    <summary>Custom metadata</summary>
    <form onSubmit={(event) => {
      event.preventDefault()
      try {
        const value = readObject(text, 'Custom metadata')
        onChange(value)
        setError('')
        void onAction('metadata', { custom: value })
      } catch (reason) { setError((reason as Error).message) }
    }}>
      <label className="bs-field">Custom key/value pairs<textarea rows={4} value={text} onChange={(event) => setText(event.target.value)} /></label>
      {error && <p className="bs-error" role="alert">{error}</p>}
      <button type="submit" disabled={!enabled}>Apply to queued and new plans</button>
    </form>
  </details>
}
