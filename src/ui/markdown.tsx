import React from 'react'
import { Text } from 'ink'
import { parseInline } from './lines.js'

function Inline({ line }: { line: string }): React.ReactElement {
  const segments = parseInline(line)
  return (
    <Text>
      {segments.map((segment, index) => (
        <Text key={index} bold={segment.bold === true} color={segment.code === true ? 'cyan' : undefined}>
          {segment.code === true ? ` ${segment.text} ` : segment.text}
        </Text>
      ))}
    </Text>
  )
}

/** Markdown-lite: fenced code blocks, headings, quotes, lists, bold and inline code. */
export function Markdown({ text }: { text: string }): React.ReactElement {
  const lines = text.split('\n')
  const out: React.ReactElement[] = []
  let inFence = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      const language = line.replace(/^\s*```/, '').trim()
      if (inFence && language.length > 0) out.push(<Text key={index} dimColor>{language}</Text>)
      continue
    }
    if (inFence) {
      out.push(<Text key={index} color="cyan">{line.length === 0 ? ' ' : line}</Text>)
      continue
    }
    if (/^#{1,6}\s+/.test(line)) {
      out.push(<Text key={index} bold>{line.replace(/^#{1,6}\s+/, '')}</Text>)
      continue
    }
    if (/^\s*>/.test(line)) {
      out.push(<Text key={index} dimColor>{line.replace(/^\s*>\s?/, '')}</Text>)
      continue
    }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      out.push(<Text key={index}>  {line.trim()}</Text>)
      continue
    }
    if (line.trim().length === 0) {
      out.push(<Text key={index}> </Text>)
      continue
    }
    out.push(<Inline key={index} line={line} />)
  }
  return <>{out}</>
}
