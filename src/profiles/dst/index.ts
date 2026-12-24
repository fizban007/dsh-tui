/**
 * The DST profile: the streamlined DSH-base front end.
 *
 * No Flare commands, hints, worker lanes or `/btw` — just the plain TUI over the
 * DSH host, plus argument summaries for the DSH-base and custom-web tools the
 * core does not know by name. Phase 3 grows this module (plan/goal/permission
 * badges, subagent lanes, todo/job/firecrawl rendering) without touching the core.
 */
import type { ProfileExtension } from '../types.js'

function firstString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string') {
      const one = value.replace(/\s+/g, ' ').trim()
      if (one.length > 0) return one
    }
  }
  return undefined
}

/** The DSH-base and custom-web tools whose arguments deserve a short summary. */
function dstToolArgSummary(name: string, args: Record<string, unknown>): string | undefined {
  switch (name) {
    case 'web_search':
    case 'firecrawl_search':
      return firstString(args, 'query', 'q')
    case 'web_fetch':
    case 'firecrawl_scrape':
      return firstString(args, 'url', 'uri')
    case 'subagent': {
      const who = firstString(args, 'agent', 'name', 'type')
      const what = firstString(args, 'description', 'task', 'prompt')
      return [who, what].filter((part): part is string => part !== undefined).join(' · ') || undefined
    }
    case 'todo_write': {
      const todos = args.todos
      if (Array.isArray(todos)) return `${todos.length} item${todos.length === 1 ? '' : 's'}`
      return firstString(args, 'todos', 'content')
    }
    case 'skill':
      return firstString(args, 'skill', 'name')
    default:
      return undefined
  }
}

export const dstProfile: ProfileExtension = {
  id: 'dst',
  tools: {
    toolArgSummary: (name, args) => dstToolArgSummary(name, args),
  },
}
