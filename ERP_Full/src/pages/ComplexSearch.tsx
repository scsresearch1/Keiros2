import { useEffect, useId, useMemo, useRef, useState } from 'react'

export type ComplexOption = {
  id: string
  label: string
  hint?: string
  searchText?: string
}

function normalize(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function scoreOption(option: ComplexOption, query: string) {
  const q = normalize(query)
  if (!q) return 1
  const hay = normalize(`${option.label} ${option.hint || ''} ${option.searchText || ''}`)
  if (hay === q) return 100
  if (hay.startsWith(q)) return 80
  if (hay.includes(` ${q}`)) return 60
  if (hay.includes(q)) return 50
  const words = hay.split(' ').filter(Boolean)
  if (words.some((word) => word.startsWith(q))) return 45
  const tokens = q.split(' ').filter(Boolean)
  if (tokens.length && tokens.every((token) => hay.includes(token) || words.some((word) => word.startsWith(token)))) {
    return 30
  }
  return 0
}

export function ComplexSearch({
  value,
  options,
  onChange,
  label = 'Complex',
  placeholder = 'Search complex…',
  emptyText = 'No complexes match',
}: {
  value: string
  options: ComplexOption[]
  onChange: (id: string) => void
  label?: string
  placeholder?: string
  emptyText?: string
}) {
  const listId = useId()
  const wrapRef = useRef<HTMLLabelElement>(null)
  const selected = options.find((option) => option.id === value) ?? null
  const [text, setText] = useState(selected?.label ?? '')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    setText(selected?.label ?? '')
  }, [selected?.id, selected?.label])

  useEffect(() => {
    function onDoc(event: MouseEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  const filtered = useMemo(() => {
    const browsing = !normalize(text) || (selected && normalize(text) === normalize(selected.label))
    if (browsing) return options.slice(0, 200)
    return options
      .map((option) => ({ option, score: scoreOption(option, text) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || a.option.label.localeCompare(b.option.label))
      .slice(0, 200)
      .map((row) => row.option)
  }, [options, selected, text])

  useEffect(() => {
    setActiveIndex(0)
  }, [text, open])

  function pick(option: ComplexOption) {
    setText(option.label)
    setOpen(false)
    onChange(option.id)
  }

  function clear() {
    setText('')
    setOpen(true)
    onChange('')
  }

  return (
    <label className="k-complex-search" ref={wrapRef}>
      <span>{label}</span>
      <div className="k-complex-search__box">
        <input
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          value={text}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setText(event.target.value)
            setOpen(true)
            if (!event.target.value) onChange('')
          }}
          onKeyDown={(event) => {
            if (!open && (event.key === 'ArrowDown' || event.key === 'Enter')) {
              setOpen(true)
              return
            }
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setActiveIndex((index) => Math.min(filtered.length - 1, index + 1))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setActiveIndex((index) => Math.max(0, index - 1))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              const hit = filtered[activeIndex]
              if (hit) pick(hit)
            } else if (event.key === 'Escape') {
              setOpen(false)
              setText(selected?.label ?? '')
            }
          }}
        />
        {value || text ? (
          <button type="button" className="k-complex-search__clear" aria-label={`Clear ${label.toLowerCase()}`} onClick={clear}>
            ×
          </button>
        ) : null}
      </div>
      {open ? (
        <ul id={listId} className="k-complex-search__list" role="listbox">
          {filtered.length ? (
            filtered.map((option, index) => (
              <li key={option.id} role="option" aria-selected={option.id === value}>
                <button
                  type="button"
                  className={index === activeIndex || option.id === value ? 'is-active' : ''}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => pick(option)}
                >
                  <strong>{option.label}</strong>
                  {option.hint ? <span>{option.hint}</span> : null}
                </button>
              </li>
            ))
          ) : (
            <li className="k-complex-search__empty">{emptyText}</li>
          )}
        </ul>
      ) : null}
    </label>
  )
}
