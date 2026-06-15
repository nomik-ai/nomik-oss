import { describe, it, expect } from 'vitest'
import { humanizeTool, isMessagingTool, recordSkill, resultLine, skillRefFromTool, titleizeSkill, toolLine } from './humanizeTool'

describe('isMessagingTool', () => {
  it('matches the bare send tools', () => {
    expect(isMessagingTool('send_message')).toBe(true)
    expect(isMessagingTool('broadcast')).toBe(true)
    expect(isMessagingTool('delegate_task')).toBe(true)
  })
  it('matches MCP-namespaced send tools (suffix after __)', () => {
    expect(isMessagingTool('mcp__agent__send_message')).toBe(true)
    expect(isMessagingTool('server__broadcast')).toBe(true)
  })
  it('does not match other tools or partial names', () => {
    expect(isMessagingTool('Read')).toBe(false)
    expect(isMessagingTool('broadcaster')).toBe(false)
    expect(isMessagingTool('send_message_now')).toBe(false)
  })
})

describe('humanizeTool', () => {
  it('humanizes Read with just the basename', () => {
    expect(humanizeTool('Read', { file_path: '/repo/src/foo.ts' })).toBe('Read foo.ts')
    expect(humanizeTool('Read', {})).toBe('Read a file')
  })

  it('humanizes Edit/MultiEdit with a +add/−del delta', () => {
    expect(humanizeTool('Edit', { file_path: 'x.ts', old_string: 'a\nb', new_string: 'a\nb\nc' })).toBe('Edited x.ts (+3/−2)')
    expect(humanizeTool('MultiEdit', { file_path: 'x.ts', old_string: 'a', new_string: 'a\nb' })).toBe('Edited x.ts (+2/−1)')
  })

  it('humanizes Write from content line count', () => {
    expect(humanizeTool('Write', { file_path: 'y.ts', content: 'a\nb' })).toBe('Wrote y.ts (+2/−0)')
  })

  it('truncates long Bash commands unless full is set', () => {
    const cmd = 'echo ' + 'x'.repeat(100)
    expect(humanizeTool('Bash', { command: cmd })).toBe(`Ran: ${cmd.slice(0, 80)}…`)
    expect(humanizeTool('Bash', { command: cmd }, { full: true })).toBe(`Ran: ${cmd}`)
  })

  it('humanizes Grep', () => {
    expect(humanizeTool('Grep', { pattern: 'TODO' })).toBe('Searched for "TODO"')
  })

  it('strips the MCP prefix before dispatching', () => {
    expect(humanizeTool('mcp__server__Read', { file_path: 'z.ts' })).toBe('Read z.ts')
  })

  it('falls back to "<tool> · <json>" for unknown tools', () => {
    expect(humanizeTool('Frobnicate', { a: 1 })).toBe('Frobnicate · {"a":1}')
    expect(humanizeTool('Frobnicate', null)).toBe('Frobnicate')
  })

  it('pretty-prints unknown-tool input when full=true', () => {
    const inp = { method: 'users.messages.list', params: { userId: 'me', maxResults: 1 } }
    expect(humanizeTool('google_workspace_gmail_api', inp, { full: true })).toBe(
      `google_workspace_gmail_api · ${JSON.stringify(inp, null, 2)}`
    )
  })
})

describe('toolLine', () => {
  it('returns null for messaging-send tools (rendered as the bubble)', () => {
    expect(toolLine('send_message', { content: 'hi' })).toBeNull()
  })
  it('returns a humanized tool line for everything else', () => {
    expect(toolLine('Read', { file_path: 'a.ts' })).toEqual({ kind: 'tool', label: 'Read a.ts' })
  })
  it('tags a skill_load line with kind "skill" (distinct dot) and a titleized label', () => {
    expect(toolLine('mcp__skills__skill_load', { name: 'catch-up-on-the-inbox' }))
      .toEqual({ kind: 'skill', label: 'Loaded skill "Catch up on the inbox"' })
  })
})

describe('skill helpers', () => {
  it('titleizes a slug for display', () => {
    expect(titleizeSkill('catch-up-on-the-inbox')).toBe('Catch up on the inbox')
    expect(titleizeSkill('draft_a_reply')).toBe('Draft a reply')
    expect(titleizeSkill('')).toBe('')
  })
  it('humanizes the skill_load / skill_list tools', () => {
    expect(humanizeTool('skill_load', { name: 'draft-a-reply' })).toBe('Loaded skill "Draft a reply"')
    expect(humanizeTool('skill_list', {})).toBe('Browsed available skills')
  })
  it('skillRefFromTool extracts a SkillRef from skill_load only', () => {
    expect(skillRefFromTool('mcp__skills__skill_load', { name: 'draft-a-reply' }))
      .toEqual({ name: 'draft-a-reply', title: 'Draft a reply' })
    expect(skillRefFromTool('skill_list', {})).toBeNull()
    expect(skillRefFromTool('Read', { file_path: 'a.ts' })).toBeNull()
  })
  it('recordSkill dedups by slug, first-wins (the influence push with the real title always arrives first)', () => {
    // skill_applied (real title) is yielded at turn assembly, before the agent's skill_load (slug-only).
    let skills = recordSkill(undefined, { name: 'draft-a-reply', title: 'Reply to a customer email' })
    skills = recordSkill(skills, { name: 'draft-a-reply', title: 'Draft a reply' }) // later skill_load → collapses in
    expect(skills).toEqual([{ name: 'draft-a-reply', title: 'Reply to a customer email' }])
  })
})

describe('resultLine', () => {
  it('returns null for messaging-send tools (no separate reply line)', () => {
    expect(resultLine('send_message', true, 'ok', undefined)).toBeNull()
  })
  it('prefers structuredContent over content and pretty-prints JSON', () => {
    const sc = { connectors: [{ kind: 'google_workspace', status: 'active' }] }
    expect(resultLine('connector_list', true, 'irrelevant text', sc)).toEqual({
      kind: 'result',
      label: `↳ connector_list · ${JSON.stringify(sc, null, 2)}`,
      ok: true,
    })
  })
  it('falls back to content when structuredContent is undefined', () => {
    expect(resultLine('Bash', true, 'hello world\n', undefined)).toEqual({
      kind: 'result',
      label: '↳ Bash · hello world\n',
      ok: true,
    })
  })
  it('uses ✗ arrow when ok=false', () => {
    expect(resultLine('connector_list', false, 'boom', undefined)).toEqual({
      kind: 'result',
      label: '✗ connector_list · boom',
      ok: false,
    })
  })
  it('strips the MCP prefix from the tool name', () => {
    expect(resultLine('mcp__server__Read', true, 'file body', undefined)).toEqual({
      kind: 'result',
      label: '↳ Read · file body',
      ok: true,
    })
  })
})
