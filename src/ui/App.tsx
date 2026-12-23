import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Box, Static, Text, useApp, useInput, useStdout } from 'ink'
import { COMMAND_GROUPS, KEY_HELP, isNativeCommand, menuMatches, parseSlash, resolveCommand } from '../core/commands.js'
import { diffCounts, diffLines, toolArgSummary, type FileDiff } from '../core/tools.js'
import { appendHistory, loadHistory } from '../state/history.js'
import { Markdown } from './markdown.js'
import type { Item, SessionController } from './controller.js'
import { buildTranscript, liveLines, sliceViewport, type RenderedLine } from './lines.js'

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return String(count)
}

function preview(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, Math.max(1, limit - 1))}…` : flat
}

function tailLines(text: string, max: number): { lines: string[]; hidden: number } {
  const lines = text.replace(/\s+$/, '').split('\n')
  if (lines.length <= max) return { lines, hidden: 0 }
  return { lines: lines.slice(-max), hidden: lines.length - max }
}

function DiffView({ files, width }: { files: FileDiff[]; width: number }): React.ReactElement {
  return (
    <>
      {files.map((file, fileIndex) => {
        const lines = diffLines(file.oldText, file.newText)
        const counts = diffCounts(lines)
        const shown = lines.slice(0, 24)
        return (
          <Box key={fileIndex} flexDirection="column">
            <Text>
              <Text dimColor>│    </Text>
              <Text color="gray">{preview(file.path, width - 24)}</Text>
              <Text color="green"> +{counts.added}</Text>
              <Text color="red"> −{counts.removed}</Text>
            </Text>
            {shown.map((line, lineIndex) => (
              <Text
                key={lineIndex}
                color={line.type === 'add' ? 'green' : line.type === 'del' ? 'red' : undefined}
                dimColor={line.type === 'ctx'}
              >
                <Text dimColor>│    </Text>{line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '} {preview(line.text, width - 10)}
              </Text>
            ))}
            {lines.length > shown.length
              ? <Text dimColor>│    … {lines.length - shown.length} more diff lines</Text>
              : null}
          </Box>
        )
      })}
    </>
  )
}

function ItemView({ item, width, showThinking }: { item: Item; width: number; showThinking: boolean }): React.ReactElement | null {
  switch (item.kind) {
    case 'user':
      return <Text color="cyan">› {item.text}</Text>
    case 'reasoning':
      return showThinking ? <Text dimColor>│ · {preview(item.text, width * 2)}</Text> : null
    case 'assistant':
      return <Markdown text={item.text} />
    case 'tool-call':
      return <Text color="yellow">├─ ● {item.name} {toolArgSummary(item.name, item.args, Math.max(24, width - 24))}</Text>
    case 'tool-result': {
      const mark = item.status === 'ok' ? '✓' : '✗'
      const color = item.status === 'ok' ? 'gray' : 'red'
      const tail = tailLines(item.output, item.status === 'ok' ? 4 : 6)
      return (
        <Box flexDirection="column">
          <Text color={color}>│  {mark} {item.name}{tail.lines.length === 0 && (item.diffs === undefined || item.diffs.length === 0) ? ' — no output' : ''}</Text>
          {tail.hidden > 0 ? <Text dimColor>│    … {tail.hidden} earlier lines (Ctrl+O for all)</Text> : null}
          {tail.lines.map((line, index) => (
            <Text key={index} dimColor>│    {preview(line, width - 8)}</Text>
          ))}
          {item.diffs !== undefined ? <DiffView files={item.diffs} width={width} /> : null}
        </Box>
      )
    }
    case 'turn-end':
      return (
        <Text color={item.reason === 'completed' ? 'green' : 'yellow'} dimColor>
          ╰─ {item.reason === 'completed' ? 'done' : item.reason}{item.durationMs === undefined ? '' : ` · ${(item.durationMs / 1000).toFixed(1)}s`}
        </Text>
      )
    case 'notice':
      return (
        <Box flexDirection="column">
          {item.text.split('\n').map((line, index) => (
            <Text key={index} color={item.level === 'error' ? 'red' : 'yellow'}>▸ {preview(line, width - 4)}</Text>
          ))}
        </Box>
      )
  }
}

interface HelpLine { text: string; bold?: boolean; dim?: boolean; color?: string }

function helpLines(width: number, rows: number): HelpLine[] {
  const lines: HelpLine[] = []
  for (const group of COMMAND_GROUPS) {
    lines.push({ text: group.group, bold: true })
    for (const command of group.commands) {
      lines.push({ text: `  ${command.name.padEnd(12)} ${preview(command.about, Math.max(20, width - 18))}`, dim: true })
    }
  }
  lines.push({ text: ' ' })
  lines.push({ text: 'Keys', bold: true })
  for (const [keys, about] of KEY_HELP) {
    lines.push({ text: `  ${keys.padEnd(24)} ${about}`, dim: true })
  }
  return lines.slice(0, Math.max(10, rows - 8))
}

function SpanLine({ line }: { line: RenderedLine }): React.ReactElement {
  if (line.spans.length === 0) return <Text> </Text>
  return (
    <Text>
      {line.spans.map((span, index) => (
        <Text key={index} color={span.color} dimColor={span.dim === true} bold={span.bold === true}>{span.text}</Text>
      ))}
    </Text>
  )
}

interface PickerItem { label: string; hint?: string; value: string }
interface Picker { action: 'model' | 'effort'; title: string; items: PickerItem[]; index: number }

export function App({ controller, targetName, fullscreen }: { controller: SessionController; targetName: string; fullscreen: boolean }): React.ReactElement {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [input, setInput] = useState('')
  const [cursor, setCursor] = useState(0)
  const [menuIndex, setMenuIndex] = useState(0)
  const [menuDismissed, setMenuDismissed] = useState(false)
  const [historyIndex, setHistoryIndex] = useState<number | null>(null)
  const draft = useRef('')
  const [history, setHistory] = useState<string[]>(() => loadHistory(targetName))
  const [picker, setPicker] = useState<Picker | undefined>(undefined)
  const [helpOpen, setHelpOpen] = useState(false)
  const [anchor, setAnchor] = useState<number | null>(null)
  const [, setTick] = useState(0)
  const [dims, setDims] = useState({ cols: 80, rows: 24 })
  const busySince = useRef<number | undefined>(undefined)
  const { exit } = useApp()
  const { stdout } = useStdout()

  useEffect(() => {
    const stream = stdout as unknown as {
      columns?: number; rows?: number
      on?: (event: string, listener: () => void) => void
      off?: (event: string, listener: () => void) => void
    }
    const update = (): void => {
      setDims({ cols: stream.columns ?? 80, rows: stream.rows ?? 24 })
      setTick(value => value + 1)
    }
    update()
    stream.on?.('resize', update)
    return () => { stream.off?.('resize', update) }
  }, [stdout])

  const busy = state.inFlight || state.status === 'running'
  useEffect(() => {
    if (!busy) { busySince.current = undefined; return }
    busySince.current ??= Date.now()
    const timer = setInterval(() => { setTick(value => value + 1) }, 200)
    return () => { clearInterval(timer) }
  }, [busy])

  const width = dims.cols
  const rows = dims.rows
  const menu = menuDismissed ? [] : menuMatches(input)
  const menuSelection = Math.min(menuIndex, Math.max(0, menu.length - 1))

  useEffect(() => { setMenuIndex(0) }, [input])
  useEffect(() => { setAnchor(null) }, [state.sessionId])

  const quit = (): void => {
    void controller.close().finally(() => { exit() })
  }

  const remember = (text: string): void => {
    setHistory(current => {
      if (current[current.length - 1] === text) return current
      const next = [...current, text].slice(-200)
      return next
    })
    appendHistory(text, targetName)
  }

  const copyLast = (): void => {
    const text = controller.lastAssistantText()
    if (text === undefined) { controller.addNotice('nothing to copy yet'); return }
    process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)
    controller.addNotice(`copied ${text.length} chars (OSC 52)`)
  }

  const runLocalCommand = async (name: string, _args: string): Promise<void> => {
    switch (name) {
      case '/help': setHelpOpen(true); break
      case '/quit': quit(); break
      case '/thinking': controller.toggleThinking(); break
      case '/new': await controller.newSession(); break
      case '/status': controller.addNotice(controller.statusLines().join('\n')); break
      case '/copy': copyLast(); break
      case '/model': {
        try {
          const catalog = await controller.catalog()
          const items: PickerItem[] = catalog.models.map(model => ({
            label: `${model.provider}/${model.id}`,
            ...(model.description !== undefined ? { hint: model.description } : model.name !== model.id ? { hint: model.name } : {}),
            value: `${model.provider}\u0000${model.id}`,
          }))
          if (items.length === 0) { controller.addNotice('no models in this profile catalog', 'error'); break }
          setPicker({ action: 'model', title: 'model', items, index: 0 })
        } catch (error) {
          controller.addNotice(`model list failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
        }
        break
      }
      case '/effort': {
        try {
          const info = await controller.modelInfo()
          if (info.reasoningEfforts.length === 0) {
            controller.addNotice(`${info.provider}/${info.id} declares no reasoning efforts`)
            break
          }
          const items: PickerItem[] = [
            { label: 'default', ...(info.defaultEffort === undefined ? {} : { hint: `model default (${info.defaultEffort})` }), value: '' },
            ...info.reasoningEfforts.map(effort => ({
              label: effort.id,
              ...(effort.description === undefined ? (effort.name !== effort.id ? { hint: effort.name } : {}) : { hint: effort.description }),
              value: effort.id,
            })),
          ]
          setPicker({ action: 'effort', title: `effort · ${info.provider}/${info.id}`, items, index: 0 })
        } catch (error) {
          controller.addNotice(`effort list failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
        }
        break
      }
      default:
        controller.addNotice(`unknown command ${name}`, 'error')
    }
  }

  const submitText = (text: string): void => {
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    setInput('')
    setCursor(0)
    setMenuDismissed(false)
    setHistoryIndex(null)
    setAnchor(null)
    if (trimmed.startsWith('/')) {
      const parsed = parseSlash(trimmed)
      if (parsed !== undefined) {
        const command = resolveCommand(parsed.name)
        if (command !== undefined && command.kind === 'local') {
          void runLocalCommand(command.name, parsed.args)
          return
        }
        if (isNativeCommand(parsed.name)) {
          remember(trimmed)
          void controller.submit(trimmed)
          return
        }
      }
    }
    remember(trimmed)
    void controller.submit(trimmed)
  }

  const choosePicker = async (current: Picker, item: PickerItem): Promise<void> => {
    setPicker(undefined)
    if (current.action === 'model') {
      const [provider, model] = item.value.split('\u0000')
      await controller.setModel(provider ?? '', model ?? '')
    } else {
      await controller.setEffort(item.value === '' ? null : item.value)
    }
  }

  const edit = (transform: (value: string, position: number) => { value: string; position: number }): void => {
    const result = transform(input, cursor)
    setInput(result.value)
    setCursor(Math.max(0, Math.min(result.value.length, result.position)))
    setMenuDismissed(false)
    setHistoryIndex(null)
  }

  const pickerStart = picker === undefined ? 0 : Math.max(0, Math.min(picker.index - 5, picker.items.length - 11))
  const pickerShown = picker === undefined ? 0 : picker.items.slice(pickerStart, pickerStart + 11).length
  const helpLineCount = helpOpen ? helpLines(width, rows).length + 1 : 0
  const menuShown = menu.length > 0 ? Math.min(8, menu.length) : 0
  const inputLineCount = input.split('\n').length
  const statusLineCount = state.pendingApproval !== undefined || state.hint.length > 0 ? 1 : 0
  const fixedLines = 1 + statusLineCount + (picker === undefined ? 0 : 2 + pickerShown) + helpLineCount + menuShown + inputLineCount
  const viewportHeight = Math.max(3, rows - fixedLines)
  const allLines = [...buildTranscript(state, width), ...liveLines(state.live, width, state.showThinking)]
  const slice = sliceViewport(allLines, viewportHeight, anchor)

  useInput((chunk, key) => {
    if (picker !== undefined) {
      if (key.escape) { setPicker(undefined); return }
      if (key.upArrow || (key.ctrl && chunk === 'p')) {
        setPicker({ ...picker, index: (picker.index - 1 + picker.items.length) % picker.items.length })
        return
      }
      if (key.downArrow || (key.ctrl && chunk === 'n')) {
        setPicker({ ...picker, index: (picker.index + 1) % picker.items.length })
        return
      }
      if (key.return) {
        const item = picker.items[picker.index]
        if (item !== undefined) void choosePicker(picker, item)
        return
      }
      return
    }
    if (helpOpen) {
      if (key.escape || key.return || chunk === 'q') setHelpOpen(false)
      return
    }
    if (state.pendingApproval !== undefined) {
      if (key.escape) { controller.answerApproval('cancelled'); return }
      if (chunk === 'y' || chunk === 'Y') { controller.answerApproval('allowed-once'); return }
      if (chunk === 'n' || chunk === 'N') { controller.answerApproval('rejected'); return }
      return
    }
    if (fullscreen) {
      const page = Math.max(1, viewportHeight - 1)
      if (key.pageUp) {
        setAnchor(current => { const top = current ?? slice.maxTop; return Math.max(0, top - page) })
        return
      }
      if (key.pageDown) {
        setAnchor(current => {
          if (current === null) return null
          const next = current + page
          return next >= slice.maxTop ? null : next
        })
        return
      }
      if (anchor !== null && key.home) { setAnchor(0); return }
      if (anchor !== null && key.end) { setAnchor(null); return }
    }
    if (key.ctrl && chunk === 'c') {
      if (busy) { void controller.cancel(); return }
      if (input.length > 0) { setInput(''); setCursor(0); return }
      quit()
      return
    }
    if (key.ctrl && chunk === 'd') { quit(); return }
    if (key.ctrl && chunk === 'l') { setTick(value => value + 1); return }
    if (key.ctrl && chunk === 'o') {
      for (let index = state.items.length - 1; index >= 0; index--) {
        const item = state.items[index]
        if (item?.kind === 'tool-result' && item.output.length > 0) {
          controller.addNotice(`full output of ${item.name}:\n${item.output}`)
          break
        }
      }
      return
    }
    if (chunk === '?' && input.length === 0 && !key.ctrl && !key.meta) { setHelpOpen(true); return }

    if (menu.length > 0) {
      if (key.upArrow || (key.ctrl && chunk === 'p')) {
        setMenuIndex((menuSelection - 1 + menu.length) % menu.length)
        return
      }
      if (key.downArrow || (key.ctrl && chunk === 'n')) {
        setMenuIndex((menuSelection + 1) % menu.length)
        return
      }
      if (key.tab) {
        const match = menu[menuSelection]
        if (match !== undefined) {
          setInput(`${match.name} `)
          setCursor(match.name.length + 1)
          setMenuDismissed(true)
        }
        return
      }
      if (key.escape) { setMenuDismissed(true); return }
      if (key.return && !key.ctrl && !key.meta) {
        const match = menu[menuSelection]
        if (match !== undefined) submitText(match.name)
        return
      }
    }

    if ((key.upArrow || key.downArrow) && menu.length === 0) {
      if (history.length === 0) return
      if (key.upArrow) {
        if (historyIndex === null) { draft.current = input; setHistoryIndex(history.length - 1); const entry = history[history.length - 1] ?? ''; setInput(entry); setCursor(entry.length) }
        else { const next = Math.max(0, historyIndex - 1); setHistoryIndex(next); const entry = history[next] ?? ''; setInput(entry); setCursor(entry.length) }
      } else if (historyIndex !== null) {
        const next = historyIndex + 1
        if (next >= history.length) { setHistoryIndex(null); setInput(draft.current); setCursor(draft.current.length) }
        else { setHistoryIndex(next); const entry = history[next] ?? ''; setInput(entry); setCursor(entry.length) }
      }
      return
    }

    if (key.ctrl && chunk === 'a') { setCursor(0); return }
    if (key.ctrl && chunk === 'e') { setCursor(input.length); return }
    if (key.home) { setCursor(0); return }
    if (key.end) { setCursor(input.length); return }
    if (key.leftArrow) { setCursor(position => Math.max(0, position - 1)); return }
    if (key.rightArrow) { setCursor(position => Math.min(input.length, position + 1)); return }
    if (key.ctrl && chunk === 'u') { edit((value, position) => ({ value: value.slice(position), position: 0 })); return }
    if (key.ctrl && chunk === 'w') {
      edit((value, position) => {
        const before = value.slice(0, position)
        const trimmed = before.replace(/\S+\s*$/, '')
        return { value: trimmed + value.slice(position), position: trimmed.length }
      })
      return
    }
    if (key.backspace) {
      edit((value, position) => position === 0 ? { value, position } : ({ value: value.slice(0, position - 1) + value.slice(position), position: position - 1 }))
      return
    }
    if (key.delete) {
      edit((value, position) => position >= value.length ? { value, position } : ({ value: value.slice(0, position) + value.slice(position + 1), position }))
      return
    }
    if (key.return) {
      if (key.ctrl || key.meta) { edit((value, position) => ({ value: `${value.slice(0, position)}\n${value.slice(position)}`, position: position + 1 })); return }
      submitText(input)
      return
    }
    if (!key.ctrl && !key.meta && !key.escape && !key.tab && /[\r\n]/.test(chunk)) {
      // A pasted or type-ahead chunk carrying Enter: \r submits, \n inserts a newline.
      if (chunk.includes('\r')) {
        const [head, ...rest] = chunk.split('\r')
        submitText(`${input.slice(0, cursor)}${head ?? ''}${input.slice(cursor)}`)
        const remainder = rest.join('\r').replace(/^\n/, '')
        if (remainder.length > 0) { setInput(remainder); setCursor(remainder.length) }
        return
      }
      edit((value, position) => ({ value: value.slice(0, position) + chunk + value.slice(position), position: position + chunk.length }))
      return
    }
    if (!key.ctrl && !key.meta && !key.escape && !key.tab && !key.return && !key.backspace && !key.delete
      && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow && chunk.length > 0) {
      edit((value, position) => ({ value: value.slice(0, position) + chunk + value.slice(position), position: position + chunk.length }))
    }
  }, { isActive: true })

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
    if (state.contextWindow !== undefined && state.usage.inputTokens !== undefined) {
      footer += ` │ ctx ${formatTokens(state.usage.inputTokens)}/${formatTokens(state.contextWindow)}`
    }
  }
  footer += ` │ ${state.profile} │ ${state.sessionId.slice(0, 8)}`
  if (fullscreen && anchor !== null) footer += ` │ ↑${slice.above} ↓${slice.below}`

  const inputBefore = input.slice(0, cursor)
  const inputAt = input[cursor] ?? ' '
  const inputAfter = input.slice(cursor + 1)

  return (
    <Box flexDirection="column" height={fullscreen ? rows : undefined}>
      {fullscreen
        ? (
          <Box flexDirection="column" height={viewportHeight}>
            {slice.lines.map((line, index) => <SpanLine key={index} line={line} />)}
          </Box>
        )
        : (
          <>
            <Static key={state.sessionId} items={state.items}>
              {(item) => <ItemView key={item.id} item={item} width={width} showThinking={state.showThinking} />}
            </Static>
            {state.showThinking && state.live.reasoning.length > 0
              ? <Text dimColor>│ · {preview(state.live.reasoning, width * 2)}</Text>
              : null}
            {liveTools.map((tool, index) => (
              <Text key={`live-tool-${index}`} color="yellow">├─ ● {tool.name || 'tool'} {toolArgSummary(tool.name, tool.args, Math.max(24, width - 24))}</Text>
            ))}
            {state.live.text.length > 0 ? <Text>{state.live.text}</Text> : null}
          </>
        )}

      {picker !== undefined
        ? (
          <Box flexDirection="column">
            <Text bold>{picker.title}</Text>
            {picker.items.slice(pickerStart, pickerStart + 11).map((item, offset) => {
              const index = pickerStart + offset
              return (
                <Text key={item.value + index} color={index === picker.index ? 'cyan' : undefined}>
                  {index === picker.index ? '› ' : '  '}{item.label}{item.hint === undefined ? '' : ` — ${preview(item.hint, Math.max(20, width - 30))}`}
                </Text>
              )
            })}
            <Text dimColor>Up/Down choose · Enter select · Esc cancel</Text>
          </Box>
        )
        : null}

      {helpOpen
        ? (
          <Box flexDirection="column">
            {helpLines(width, rows).map((line, index) => (
              <Text key={index} bold={line.bold === true} dimColor={line.dim === true} color={line.color}>
                {line.text}
              </Text>
            ))}
            <Text dimColor>Esc close</Text>
          </Box>
        )
        : null}

      <Text dimColor>{footer}</Text>
      {state.pendingApproval !== undefined
        ? <Text color="yellow">allow {state.pendingApproval.toolName}{state.pendingApproval.reason === undefined ? '' : ` (${preview(state.pendingApproval.reason, 60)})`}?  [y] allow once · [n] reject · Esc cancel</Text>
        : state.hint.length > 0 ? <Text color="yellow">{state.hint}</Text> : null}

      {menu.length > 0
        ? (
          <Box flexDirection="column">
            {menu.slice(0, 8).map((command, index) => (
              <Text key={command.name} color={index === menuSelection ? 'cyan' : undefined} dimColor={index !== menuSelection}>
                {index === menuSelection ? '› ' : '  '}{command.name.padEnd(12)} {command.about}
              </Text>
            ))}
          </Box>
        )
        : null}

      <Box>
        <Text color="cyan">› </Text>
        {input.length === 0
          ? <Text dimColor>{busy ? 'running…' : 'type a prompt, or / for commands'}</Text>
          : <Text>{inputBefore}<Text inverse>{inputAt}</Text>{inputAfter}</Text>}
      </Box>
    </Box>
  )
}
