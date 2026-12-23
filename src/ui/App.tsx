import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Box, Text, useApp, useInput, useStdout } from 'ink'
import type { Item, SessionController } from './controller.js'

function preview(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

function argSummary(args: string, limit: number): string {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>
    if (parsed !== null && typeof parsed === 'object') {
      const first = Object.entries(parsed)[0]
      if (first !== undefined) return preview(`${first[0]}: ${typeof first[1] === 'string' ? first[1] : JSON.stringify(first[1])}`, limit)
    }
  } catch { /* raw argument text */ }
  return preview(args, limit)
}

function ItemView({ item, width }: { item: Item; width: number }): React.ReactElement {
  switch (item.kind) {
    case 'user':
      return <Text color="cyan">› {item.text}</Text>
    case 'assistant':
      return <Text>{item.text}</Text>
    case 'reasoning':
      return <Text dimColor>· {preview(item.text, width * 2)}</Text>
    case 'notice':
      return <Text color={item.level === 'error' ? 'red' : 'yellow'}>{item.text}</Text>
    case 'tool': {
      const mark = item.status === 'running' ? '…' : item.status === 'ok' ? '✓' : '✗'
      const color = item.status === 'error' ? 'red' : item.status === 'ok' ? 'gray' : 'yellow'
      return (
        <Box flexDirection="column">
          <Text color={color}>● {item.name} {argSummary(item.args, Math.max(20, width - 34))} {mark}</Text>
          {item.output !== undefined && item.output.length > 0
            ? <Text dimColor>  {preview(item.output, width - 6)}</Text>
            : null}
        </Box>
      )
    }
  }
}

export function App({ controller }: { controller: SessionController }): React.ReactElement {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [input, setInput] = useState('')
  const [tick, setTick] = useState(0)
  const busySince = useRef<number | undefined>(undefined)
  const { exit } = useApp()
  const { stdout } = useStdout()
  const size = stdout as unknown as { columns?: number; rows?: number } | undefined
  const width = size?.columns ?? 80
  const rows = size?.rows ?? 24
  const busy = state.inFlight || state.status === 'running'

  useEffect(() => {
    if (!busy) { busySince.current = undefined; return }
    busySince.current ??= Date.now()
    const timer = setInterval(() => { setTick(value => value + 1) }, 200)
    return () => { clearInterval(timer) }
  }, [busy])

  const quit = (): void => {
    void controller.close().finally(() => { exit() })
  }

  useInput((chunk, key) => {
    if (state.pendingApproval !== undefined) {
      if (key.escape) { controller.answerApproval('cancelled'); return }
      if (chunk === 'y' || chunk === 'Y') { controller.answerApproval('allowed-once'); return }
      if (chunk === 'n' || chunk === 'N') { controller.answerApproval('rejected'); return }
      return
    }
    if (key.ctrl && chunk === 'c') {
      if (busy) { void controller.cancel(); return }
      if (input.length > 0) { setInput(''); return }
      quit()
      return
    }
    if (key.ctrl && chunk === 'd') { quit(); return }
    // Multi-character chunks may carry Enter (type-ahead or paste): split on newlines instead of ignoring it.
    if (!key.ctrl && !key.meta && /[\r\n]/.test(chunk)) {
      const parts = chunk.split(/\r\n|\r|\n/)
      const remainder = parts.pop() ?? ''
      const text = (input + parts.join('\n')).trim()
      setInput(remainder)
      if (text.length > 0) void controller.submit(text)
      return
    }
    if (key.return) {
      if (key.ctrl || key.meta) { setInput(current => current + '\n'); return }
      const text = input
      setInput('')
      void controller.submit(text)
      return
    }
    if (key.backspace || key.delete) {
      setInput(current => current.slice(0, -1))
      return
    }
    if (key.escape || key.tab || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) return
    if (!key.ctrl && !key.meta && chunk.length > 0) setInput(current => current + chunk)
  }, { isActive: true })

  const maxItems = Math.max(4, rows - 9)
  const hidden = Math.max(0, state.items.length - maxItems)
  const visible = state.items.slice(-maxItems)
  const liveTools = Object.entries(state.live.tools)
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(entry => entry[1])
  const elapsed = busySince.current === undefined ? 0 : Math.max(0, (Date.now() - busySince.current) / 1000)

  let footer = `${state.route.provider}/${state.route.model}`
  if (state.route.reasoningEffort !== undefined) footer += ` · ${state.route.reasoningEffort}`
  if (state.title.length > 0) footer += ` · ${state.title}`
  footer += busy ? ` │ running ${elapsed.toFixed(1)}s` : ' │ idle'
  if (state.usage !== undefined) {
    const tokens = state.usage.outputTokens ?? state.usage.totalTokens
    if (tokens !== undefined) footer += ` │ ${tokens} tok`
  }
  footer += ` │ ${state.sessionId.slice(0, 8)}`

  return (
    <Box flexDirection="column">
      {hidden > 0 ? <Text dimColor>… {hidden} earlier item{hidden === 1 ? '' : 's'}</Text> : null}
      {visible.map(item => <ItemView key={item.id} item={item} width={width} />)}
      {state.live.reasoning.length > 0 ? <Text dimColor>· {preview(state.live.reasoning, width * 2)}</Text> : null}
      {liveTools.map((tool, index) => (
        <Text key={`live-tool-${index}`} color="yellow">● {tool.name || 'tool'} {argSummary(tool.args, Math.max(20, width - 34))} …</Text>
      ))}
      {state.live.text.length > 0 ? <Text>{state.live.text}</Text> : null}
      <Text dimColor>{footer}</Text>
      {state.pendingApproval !== undefined
        ? <Text color="yellow">allow {state.pendingApproval.toolName}{state.pendingApproval.reason === undefined ? '' : ` (${preview(state.pendingApproval.reason, 60)})`}?  [y] allow once · [n] reject · Esc cancel</Text>
        : state.hint.length > 0 ? <Text color="yellow">{state.hint}</Text> : null}
      <Box>
        <Text color="cyan">› </Text>
        {input.length > 0
          ? <Text>{input}</Text>
          : <Text dimColor>{busy ? 'running…' : 'type a prompt'}</Text>}
      </Box>
    </Box>
  )
}
