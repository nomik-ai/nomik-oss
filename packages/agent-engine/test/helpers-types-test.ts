#!/usr/bin/env tsx
// Layer A — engine helper unit tests.
//
// Locks the SQUAD_PREFIX restoration + TOOL_ALIASES table + passthrough behavior
// of `normalizeToolName`. The agent worker's commitment-tracking + trace humanizer
// + tool_use event emission all key off canonical tool names; a regression here
// would mis-route open-task tracking and break observability across engines.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeToolName, SQUAD_PREFIX } from '../src/engines/types';

test('normalizeToolName: returns the raw value unchanged when falsy', () => {
  assert.equal(normalizeToolName(''), '');
  assert.equal(normalizeToolName(undefined as unknown as string), undefined);
  assert.equal(normalizeToolName(null as unknown as string), null);
});

test('normalizeToolName: already-prefixed squad tool is passthrough', () => {
  assert.equal(normalizeToolName('mcp__squad__board_task_claim'), 'mcp__squad__board_task_claim');
  assert.equal(normalizeToolName('mcp__squad__send_message'), 'mcp__squad__send_message');
  assert.equal(normalizeToolName('mcp__squad__memory_search'), 'mcp__squad__memory_search');
  assert.equal(normalizeToolName('mcp__squad__knowledge_search'), 'mcp__squad__knowledge_search');
});

test('normalizeToolName: bare squad tools get the prefix restored', () => {
  // Board tools — pattern: board_<verb>
  assert.equal(normalizeToolName('board_task_claim'), `${SQUAD_PREFIX}board_task_claim`);
  assert.equal(normalizeToolName('board_task_update'), `${SQUAD_PREFIX}board_task_update`);
  assert.equal(normalizeToolName('board_task_create'), `${SQUAD_PREFIX}board_task_create`);
  assert.equal(normalizeToolName('board_task_get'), `${SQUAD_PREFIX}board_task_get`);

  // Floor / hand-raising
  assert.equal(normalizeToolName('raise_hand'), `${SQUAD_PREFIX}raise_hand`);
  assert.equal(normalizeToolName('lower_hand'), `${SQUAD_PREFIX}lower_hand`);

  // Messaging
  assert.equal(normalizeToolName('send_message'), `${SQUAD_PREFIX}send_message`);
  assert.equal(normalizeToolName('broadcast'), `${SQUAD_PREFIX}broadcast`);

  // Approvals + requests
  assert.equal(normalizeToolName('request_approval'), `${SQUAD_PREFIX}request_approval`);
  assert.equal(normalizeToolName('request_help'), `${SQUAD_PREFIX}request_help`);
  assert.equal(normalizeToolName('request_agent'), `${SQUAD_PREFIX}request_agent`);
  assert.equal(normalizeToolName('resolve_approval'), `${SQUAD_PREFIX}resolve_approval`);

  // Group / channel admin
  assert.equal(normalizeToolName('channel_create'), `${SQUAD_PREFIX}channel_create`);
  assert.equal(normalizeToolName('channel_member_add'), `${SQUAD_PREFIX}channel_member_add`);
  assert.equal(normalizeToolName('channel_member_remove'), `${SQUAD_PREFIX}channel_member_remove`);
  assert.equal(normalizeToolName('join_channel'), `${SQUAD_PREFIX}join_channel`);
  assert.equal(normalizeToolName('leave_channel'), `${SQUAD_PREFIX}leave_channel`);
  assert.equal(normalizeToolName('channel_archive'), `${SQUAD_PREFIX}channel_archive`);
  assert.equal(normalizeToolName('channel_policy_set'), `${SQUAD_PREFIX}channel_policy_set`);

  // Workflow / pipeline / wake
  assert.equal(normalizeToolName('start_pipeline'), `${SQUAD_PREFIX}start_pipeline`);
  assert.equal(normalizeToolName('wake_agent'), `${SQUAD_PREFIX}wake_agent`);
  assert.equal(normalizeToolName('delegate_task'), `${SQUAD_PREFIX}delegate_task`);

  // Memory + Knowledge tools (Phase 2 STRICT split: memory_* = private, knowledge_* = team)
  assert.equal(normalizeToolName('memory_search'), `${SQUAD_PREFIX}memory_search`);
  assert.equal(normalizeToolName('memory_record'), `${SQUAD_PREFIX}memory_record`);
  assert.equal(normalizeToolName('memory_promote'), `${SQUAD_PREFIX}memory_promote`);
  assert.equal(normalizeToolName('memory_list'), `${SQUAD_PREFIX}memory_list`);
  assert.equal(normalizeToolName('memory_retire'), `${SQUAD_PREFIX}memory_retire`);
  assert.equal(normalizeToolName('knowledge_search'), `${SQUAD_PREFIX}knowledge_search`);
  assert.equal(normalizeToolName('knowledge_skill_create'), `${SQUAD_PREFIX}knowledge_skill_create`);
  assert.equal(normalizeToolName('knowledge_get'), `${SQUAD_PREFIX}knowledge_get`);
  assert.equal(normalizeToolName('knowledge_list'), `${SQUAD_PREFIX}knowledge_list`);
  assert.equal(normalizeToolName('knowledge_gotcha_add'), `${SQUAD_PREFIX}knowledge_gotcha_add`);
  assert.equal(normalizeToolName('retro'), `${SQUAD_PREFIX}retro`);

  // Listing + reading
  assert.equal(normalizeToolName('agent_list'), `${SQUAD_PREFIX}agent_list`);
  assert.equal(normalizeToolName('read_channel'), `${SQUAD_PREFIX}read_channel`);
  assert.equal(normalizeToolName('get_conversation'), `${SQUAD_PREFIX}get_conversation`);
});

test('normalizeToolName: filesystem MCP aliases mapped to canonical Claude tool names', () => {
  // Read family
  assert.equal(normalizeToolName('read_file'), 'Read');
  assert.equal(normalizeToolName('read_text_file'), 'Read');
  assert.equal(normalizeToolName('read_media_file'), 'Read');

  // Write family
  assert.equal(normalizeToolName('write_file'), 'Write');
  assert.equal(normalizeToolName('create_directory'), 'Write');

  // Edit family
  assert.equal(normalizeToolName('edit_file'), 'Edit');
  assert.equal(normalizeToolName('move_file'), 'Edit');

  // Glob family
  assert.equal(normalizeToolName('list_directory'), 'Glob');
  assert.equal(normalizeToolName('directory_tree'), 'Glob');

  // Grep family
  assert.equal(normalizeToolName('search_files'), 'Grep');
});

test('normalizeToolName: shell MCP aliases mapped to Bash', () => {
  assert.equal(normalizeToolName('exec'), 'Bash');
  assert.equal(normalizeToolName('shell'), 'Bash');
  assert.equal(normalizeToolName('run_command'), 'Bash');
});

test('normalizeToolName: fetch/web aliases', () => {
  assert.equal(normalizeToolName('fetch'), 'WebFetch');
  assert.equal(normalizeToolName('web_search'), 'WebSearch');
  assert.equal(normalizeToolName('google_search'), 'WebSearch');
});

test('normalizeToolName: native Claude tool names pass through unchanged', () => {
  assert.equal(normalizeToolName('Bash'), 'Bash');
  assert.equal(normalizeToolName('Read'), 'Read');
  assert.equal(normalizeToolName('Write'), 'Write');
  assert.equal(normalizeToolName('Edit'), 'Edit');
  assert.equal(normalizeToolName('Task'), 'Task');
  assert.equal(normalizeToolName('TodoWrite'), 'TodoWrite');
  assert.equal(normalizeToolName('WebSearch'), 'WebSearch');
  assert.equal(normalizeToolName('WebFetch'), 'WebFetch');
});

test('normalizeToolName: unknown bare tool passes through unchanged', () => {
  // Anything not in the squad regex or the alias table → unchanged.
  // Catches the case where an unrecognized engine emits a tool name we don't
  // yet handle — it should still flow through, not crash.
  assert.equal(normalizeToolName('some_unknown_tool'), 'some_unknown_tool');
  assert.equal(normalizeToolName('CustomTool'), 'CustomTool');
});

test('SQUAD_PREFIX constant is the locked literal', () => {
  // Commitment tracking in agent-worker.ts keys off this exact string.
  assert.equal(SQUAD_PREFIX, 'mcp__squad__');
});
