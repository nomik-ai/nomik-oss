import { describe, it, expect } from 'vitest'
import { statusMeta, reachSummary, looksPrivateHost } from './externalAgentView'

describe('statusMeta', () => {
  it('maps each status to a label + tone', () => {
    expect(statusMeta('active')).toEqual({ label: 'Active', badge: 'success' })
    expect(statusMeta('pending').badge).toBe('secondary')
    expect(statusMeta('revoked').badge).toBe('outline')
  })
})

describe('reachSummary', () => {
  it('pluralizes and handles the empty allow-list', () => {
    expect(reachSummary([])).toBe('No reach granted')
    expect(reachSummary(['a'])).toBe('1 tool')
    expect(reachSummary(['a', 'b', 'c'])).toBe('3 tools')
  })
})

describe('looksPrivateHost (advisory client-side hint)', () => {
  it('flags loopback / metadata / RFC-1918 / internal hosts', () => {
    for (const u of [
      'http://localhost/agent', 'http://api.internal/x', 'http://box.local/x',
      'http://169.254.169.254/', 'http://127.0.0.1/', 'http://10.1.2.3/',
      'http://192.168.0.1/', 'http://172.16.5.5/', 'http://172.31.0.1/', 'http://[::1]/',
    ]) expect(looksPrivateHost(u), u).toBe(true)
  })
  it('passes public hosts (the server still re-validates)', () => {
    for (const u of ['https://agent.example.com/hook', 'http://8.8.8.8/agent', 'http://172.32.0.1/', 'http://11.0.0.1/']) {
      expect(looksPrivateHost(u), u).toBe(false)
    }
  })
  it('does not flag a malformed string (server rejects it)', () => {
    expect(looksPrivateHost('not a url')).toBe(false)
  })
})
