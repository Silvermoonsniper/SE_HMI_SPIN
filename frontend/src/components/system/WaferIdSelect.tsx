import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'

interface Props {
  wafers: string[]
  value?: string
  onChange: (wafer: string) => void
}

export function WaferIdSelect({ wafers, value, onChange }: Props) {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const options = useRef<HTMLDivElement>(null)
  const search = useRef({ prefix: '', time: 0 })
  const [active, setActive] = useState<string | null>(null)
  const open = active !== null && wafers.length > 0
  const activeIndex = Math.max(0, wafers.indexOf(active ?? ''))
  const toggle = () => setActive(open ? null : value ?? wafers[0] ?? null)
  const select = (wafer: string) => {
    setActive(null)
    onChange(wafer)
  }

  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setActive(null)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])

  useEffect(() => {
    const list = options.current
    const item = list?.children[activeIndex] as HTMLElement | undefined
    if (!list || !item) return
    // Scroll the options panel without moving the system canvas.
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop
    if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight
    }
  }, [open, activeIndex])

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    switch (event.key) {
      case 'Tab': setActive(null); return
      case 'Escape':
        if (!open) return
        setActive(null)
        break
      case 'Enter':
      case ' ':
        if (open) select(wafers[activeIndex])
        else toggle()
        break
      case 'ArrowDown':
      case 'ArrowUp': {
        const step = event.key === 'ArrowDown' ? 1 : -1
        const next = open ? Math.min(wafers.length - 1, Math.max(0, activeIndex + step)) : wafers.indexOf(value ?? '')
        setActive(wafers[next] ?? wafers[step > 0 ? 0 : wafers.length - 1])
        break
      }
      case 'Home': setActive(wafers[0]); break
      case 'End': setActive(wafers[wafers.length - 1]); break
      default: {
        if (event.key.length !== 1 || event.altKey || event.ctrlKey || event.metaKey) return
        const now = Date.now()
        const key = event.key.toLowerCase()
        const prefix = now - search.current.time < 600 ? search.current.prefix + key : key
        search.current = { time: now, prefix }
        const match = wafers.find((wafer) => wafer.toLowerCase().startsWith(prefix))
        if (match) setActive(match)
      }
    }
    event.preventDefault()
  }

  return <div ref={root} className="wafer-spot-select control-section"
    onBlur={(event) => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setActive(null) }}>
    <span id={`${id}-label`}>Wafer ID</span>
    <button type="button" className="wafer-id-trigger" role="combobox" aria-labelledby={`${id}-label`}
      aria-describedby={`${id}-value`} aria-controls={open ? `${id}-options` : undefined} aria-expanded={open} aria-haspopup="listbox"
      aria-activedescendant={open ? `${id}-option-${activeIndex}` : undefined}
      disabled={!wafers.length} onClick={toggle} onKeyDown={onKeyDown}>
      <span id={`${id}-value`}>{value ?? 'No wafer IDs available'}</span>
    </button>
    {open && <div ref={options} id={`${id}-options`} role="listbox" aria-labelledby={`${id}-label`} className="wafer-id-options"
      onMouseDown={(event) => { if (event.target !== event.currentTarget) event.preventDefault() }}>
      {wafers.map((wafer, index) => <div key={wafer} id={`${id}-option-${index}`} role="option"
        aria-selected={wafer === value} className={index === activeIndex ? 'is-active' : undefined}
        onClick={() => select(wafer)}>{wafer}</div>)}
    </div>}
  </div>
}
