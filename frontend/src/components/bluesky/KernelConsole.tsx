import { useEffect, useRef, useState } from 'react'
import { blueskyApi, type BlueskyServer } from '../../api/bluesky'

type ConsoleEntry = { text: string; image?: string; error?: boolean }
type Prompt = { text: string; password: boolean }

const plain = (value: unknown) => String(value ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')

export function KernelConsole({ server, kernelState, visible }: { server: BlueskyServer; kernelState?: string; visible: boolean }) {
  const ws = useRef<WebSocket | null>(null)
  const target = useRef<HTMLTextAreaElement>(null)
  const output = useRef<HTMLDivElement>(null)
  const history = useRef<string[]>([])
  const position = useRef(0)
  const [token, setToken] = useState('')
  const [state, setState] = useState('disconnected')
  const [notice, setNotice] = useState('')
  const [code, setCode] = useState('')
  const [entries, setEntries] = useState<ConsoleEntry[]>([])
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const [answer, setAnswer] = useState('')
  const [completions, setCompletions] = useState<{ matches: string[]; from: number; to: number } | null>(null)

  useEffect(() => () => { ws.current?.close(); ws.current = null }, [])
  useEffect(() => {
    if (!kernelState || kernelState === 'disabled') ws.current?.close(1000)
  }, [kernelState])
  useEffect(() => {
    if (visible && output.current) output.current.scrollTop = output.current.scrollHeight
  }, [entries, visible])

  const append = (entry: ConsoleEntry) => setEntries((previous) => [...previous.slice(-499), entry])
  const send = (type: string, value = '', cursor?: number) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify({ type, code: value, cursor }))
  }

  function connect() {
    if (ws.current || !token) return
    const client = new WebSocket(blueskyApi.consoleUrl(server.id))
    ws.current = client
    setState('connecting')
    setNotice('')
    client.onopen = () => client.send(JSON.stringify({ token }))
    client.onmessage = (event) => {
      if (ws.current !== client) return
      const message = JSON.parse(event.data)
      const data = message.content || {}
      switch (message.type) {
        case 'connected': setState('ready'); setToken(''); break
        case 'notice': setNotice(message.message); break
        case 'status': setState(data.execution_state === 'busy' ? 'busy' : 'ready'); break
        case 'stream': append({ text: plain(data.text), error: data.name === 'stderr' }); break
        case 'error': append({ text: plain(data.traceback?.join('\n') || data.evalue), error: true }); break
        case 'clear_output': setEntries([]); break
        case 'input_request': setPrompt({ text: plain(data.prompt), password: Boolean(data.password) }); setAnswer(''); break
        case 'complete_reply':
          setCompletions({ matches: Array.isArray(data.matches) ? data.matches : [], from: data.cursor_start, to: data.cursor_end }); break
        case 'execute_result': case 'display_data': case 'update_display_data': case 'inspect_reply': {
          const png = data.data?.['image/png']
          const jpeg = data.data?.['image/jpeg']
          append({ text: plain(data.data?.['text/plain']), image: typeof png === 'string' ? `data:image/png;base64,${png}`
            : typeof jpeg === 'string' ? `data:image/jpeg;base64,${jpeg}` : undefined })
          break
        }
      }
    }
    client.onclose = (event) => {
      if (ws.current !== client) return
      ws.current = null
      setState('disconnected')
      setPrompt(null)
      setNotice((previous) => previous || event.reason || (event.code === 1000 ? '' : 'The IPython connection closed.'))
    }
    client.onerror = () => setNotice('Could not connect to the IPython console.')
  }

  function execute() {
    if (state !== 'ready' || !code.trim()) return
    append({ text: `>>> ${code}` })
    history.current.push(code)
    position.current = history.current.length
    send('execute', code)
    setCode('')
    setCompletions(null)
    setState('busy')
  }

  const online = state === 'ready' || state === 'busy'
  return <section className="bs-panel" aria-label="IPython console">
    <div className="bs-panel-head"><h3>IPython Console</h3><span className="bs-muted">Kernel {online ? state : kernelState || 'offline'}</span></div>
    <div className="bs-panel-body">
      {!server.console ? <p className="bs-empty">The web console requires a server-side Bluesky console token.</p> : !online && <form className="bs-actions" onSubmit={(event) => { event.preventDefault(); connect() }}>
        <label>Console token <input type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} /></label>
        <button className="bs-primary" disabled={state === 'connecting' || !token || !kernelState || kernelState === 'disabled'}>{state === 'connecting' ? 'Connecting…' : 'Connect to kernel'}</button>
      </form>}
      {notice && <p className="bs-warning" role="status">{notice}</p>}
      <div ref={output} className="bs-console-output" role="log" aria-label="IPython output">
        {entries.map((entry, index) => <div key={index} className={entry.error ? 'bs-console-error' : ''}>
          {entry.text && <pre>{entry.text}</pre>}{entry.image && <img src={entry.image} alt="IPython output" />}
        </div>)}
      </div>
      {online && <>
        {prompt && <form className="bs-actions" onSubmit={(event) => { event.preventDefault(); send('input', answer); setPrompt(null); setAnswer('') }}>
          <label>{prompt.text || 'Kernel input'} <input type={prompt.password ? 'password' : 'text'} value={answer} onChange={(event) => setAnswer(event.target.value)} /></label>
          <button>Send input</button>
        </form>}
        <label className="bs-field">Python code<textarea ref={target} rows={5} value={code} spellCheck={false}
          onChange={(event) => { setCode(event.target.value); setCompletions(null) }} onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); execute() }
            else if (event.ctrlKey && event.key === ' ') { event.preventDefault(); send('complete', code, target.current?.selectionStart) }
            else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
              event.preventDefault()
              position.current = Math.max(0, Math.min(history.current.length, position.current + (event.key === 'ArrowUp' ? -1 : 1)))
              setCode(history.current[position.current] || '')
            }
          }} /></label>
        {completions && <div className="bs-actions" aria-label="Completions">
          {completions.matches.length ? completions.matches.slice(0, 30).map((value) => <button key={value} onClick={() => {
            setCode((previous) => previous.slice(0, completions.from) + value + previous.slice(completions.to)); setCompletions(null); target.current?.focus()
          }}>{value}</button>) : <small>No completions.</small>}
        </div>}
        <div className="bs-actions">
          <button className="bs-primary" disabled={state !== 'ready' || !code.trim()} onClick={execute}>Run code</button>
          <button disabled={state !== 'busy'} onClick={() => send('interrupt')}>Interrupt</button>
          <button disabled={state !== 'ready'} onClick={() => send('complete', code, target.current?.selectionStart)}>Complete</button>
          <button disabled={state !== 'ready' || !code.trim()} onClick={() => send('inspect', code, target.current?.selectionStart)}>Inspect</button>
          <button onClick={() => setEntries([])}>Clear output</button>
          <button onClick={() => ws.current?.close(1000)}>Disconnect</button>
        </div>
      </>}
    </div>
  </section>
}
