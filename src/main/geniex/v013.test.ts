import { describe, expect, it } from 'vitest'
import { cliHasFeature, GENIEX_FEATURES } from '@shared/config'
import { normalizeRepoInput } from '@shared/modelRef'
import type { StoredMessage } from '@shared/chat'
import { parseServerStatus, usageEvent } from './protocol'
import { sanitizeMessages } from './client'
import { ggufLoadArgs } from './supervisor'
import { ContextTracker, DEFAULT_TOKEN_FACTOR } from '../chat/context'
import { assemblePrompt } from '../chat/prompt'

// GenieX 0.10.0 → 0.13.0 surface (docs/geniex-v0.13-adoption-plan.md).

describe('cliHasFeature', () => {
  it('gates each feature on the release that introduced it', () => {
    expect(cliHasFeature('0.9.3', 'status')).toBe(true)
    expect(cliHasFeature('0.9.3', 'statusServerInfo')).toBe(false)
    expect(cliHasFeature('v0.10.0', 'statusServerInfo')).toBe(true)
    expect(cliHasFeature('0.10.1', 'cachedPromptTokens')).toBe(false)
    expect(cliHasFeature('0.11.0', 'reasoningReplay')).toBe(true)
    expect(cliHasFeature('0.12.2', 'ggufLoadFlags')).toBe(false)
    expect(cliHasFeature('0.13.0', 'ggufLoadFlags')).toBe(true)
    expect(cliHasFeature('0.13.0-rc.1', 'ggufLoadFlags')).toBe(true)
  })
  it('is null while the version is unknown', () => {
    expect(cliHasFeature(null, 'timings')).toBeNull()
    expect(cliHasFeature('garbage', 'timings')).toBeNull()
  })
  it('lists every feature with a parseable version', () => {
    for (const v of Object.values(GENIEX_FEATURES)) expect(v).toMatch(/^\d+\.\d+\.\d+$/)
  })
})

describe('parseServerStatus (GET /status, v0.10+)', () => {
  it('reads version, uptime and keep-alive (#1568)', () => {
    const s = parseServerStatus({ alive: true, version: 'v0.13.0', uptime_seconds: 125, keepalive_seconds: 600, models: [] }, 1)
    expect(s).toMatchObject({ supported: true, version: 'v0.13.0', uptimeSeconds: 125, keepaliveSeconds: 600, models: [] })
  })
  it('leaves them null on a 0.9.3 body', () => {
    const s = parseServerStatus({ alive: true, models: [] }, 1)
    expect(s).toMatchObject({ version: null, uptimeSeconds: null, keepaliveSeconds: null })
  })
})

describe('usageEvent', () => {
  it('passes cached_tokens through when the server reports it (GenieX ≥ 0.11.0, #1632)', () => {
    const ev = usageEvent({ prompt_tokens: 900, completion_tokens: 20, total_tokens: 920, prompt_tokens_details: { cached_tokens: 850 } })
    expect(ev).toEqual({ type: 'usage', prompt_tokens: 900, completion_tokens: 20, total_tokens: 920, cached_tokens: 850 })
  })
  it('keeps a reported 0 (cache miss) and omits the field on older CLIs', () => {
    expect(usageEvent({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } }).cached_tokens).toBe(0)
    expect('cached_tokens' in usageEvent({ prompt_tokens: 10 })).toBe(false)
  })
  it('still carries speculative-decoding counts', () => {
    const ev = usageEvent({ completion_tokens: 50, completion_tokens_details: { accepted_prediction_tokens: 30, rejected_prediction_tokens: 5 } })
    expect(ev).toMatchObject({ accepted: 30, rejected: 5 })
  })
})

describe('ContextTracker with cached prompt tokens', () => {
  it('calibrates on a continuation turn once cached_tokens proves prompt_tokens is the full prompt', () => {
    const t = new ContextTracker()
    // 0.9.x semantics: 300 newly prefilled of a ~1000-token prompt → ignored.
    t.observe('c', 1000, 300)
    expect(t.factorFor('c')).toBe(DEFAULT_TOKEN_FACTOR)
    // 0.11+: the same turn reports the whole prompt (1500) with 1200 reused → learn the 1.5 ratio.
    t.observe('c', 1000, 1500, 1200)
    expect(t.factorFor('c')).toBeCloseTo(1.575, 3)
  })
  it('treats cached_tokens 0 as no proof (QAIRT counts evaluated tokens only)', () => {
    const t = new ContextTracker()
    t.observe('c', 1000, 300, 0)
    expect(t.factorFor('c')).toBe(DEFAULT_TOKEN_FACTOR)
  })
})

function msg(role: StoredMessage['role'], content: string, extra: Partial<StoredMessage> = {}): StoredMessage {
  return { id: Math.random().toString(36), conversationId: 'c', seq: 0, role, content, reasoning: null, toolCalls: null, toolCallId: null, name: null, model: null, status: 'complete', error: null, metrics: null, attachments: [], createdAt: 0, ...extra }
}

describe('reasoning replay (GenieX ≥ 0.11.0, #1673)', () => {
  const call = { id: 'call_1', type: 'function' as const, function: { name: 'list_dir', arguments: '{}' } }
  const history = [
    msg('user', 'first question'),
    msg('assistant', 'old answer', { reasoning: 'old thoughts' }),
    msg('user', 'list the files'),
    msg('assistant', '', { reasoning: 'I should list the directory', toolCalls: [call] }),
    msg('tool', 'a.txt b.txt', { toolCallId: 'call_1', name: 'list_dir' }),
  ]

  it('replays only the reasoning of the assistant turns after the last user message', () => {
    const r = assemblePrompt(history, { systemPrompt: null, contextTokens: 4096, maxTokens: 256, vision: false, replayReasoning: true })
    const assistants = r.messages.filter((m) => m.role === 'assistant')
    expect(assistants[0].reasoning_content).toBeUndefined()
    expect(assistants[1].reasoning_content).toBe('I should list the directory')
  })

  it('counts the replayed reasoning in the estimate', () => {
    const off = assemblePrompt(history, { systemPrompt: null, contextTokens: 4096, maxTokens: 256, vision: false })
    const on = assemblePrompt(history, { systemPrompt: null, contextTokens: 4096, maxTokens: 256, vision: false, replayReasoning: true })
    expect(on.rawTokens).toBeGreaterThan(off.rawTokens)
    expect(off.messages.some((m) => m.reasoning_content)).toBe(false)
  })

  it('sends reasoning_content on assistant messages only and never Studio\'s own reasoning field', () => {
    const wire = sanitizeMessages([
      { role: 'user', content: 'q', reasoning_content: 'nope' },
      { role: 'assistant', content: 'a', reasoning: 'internal', reasoning_content: 'replayed' },
      { role: 'assistant', content: 'b', reasoning: 'internal' },
    ])
    expect(wire).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a', reasoning_content: 'replayed' },
      { role: 'assistant', content: 'b' },
    ])
  })
})

describe('ggufLoadArgs (serve --load-mode / --lazy-mode, GenieX ≥ 0.13.0)', () => {
  it('passes the flags only to a CLI that has them', () => {
    const g = { ggufLoadMode: 'mmap' as const, ggufLazyMode: 'on' as const }
    expect(ggufLoadArgs(g, '0.13.0')).toEqual(['--load-mode', 'mmap', '--lazy-mode', 'on'])
    expect(ggufLoadArgs(g, '0.12.2')).toEqual([])
    expect(ggufLoadArgs(g, null)).toEqual([])
  })
  it('keeps GenieX defaults when unset', () => {
    expect(ggufLoadArgs({ ggufLoadMode: null, ggufLazyMode: null }, '0.13.0')).toEqual([])
  })
})

describe('normalizeRepoInput (GenieX ≥ 0.12 refuses hub URLs, #1684)', () => {
  it('turns pasted hub URLs into owner/name and the hub', () => {
    expect(normalizeRepoInput('https://huggingface.co/unsloth/Qwen3-4B-GGUF')).toEqual({ repo: 'unsloth/Qwen3-4B-GGUF', hub: 'hf' })
    expect(normalizeRepoInput('huggingface.co/unsloth/Qwen3-4B-GGUF/tree/main')).toEqual({ repo: 'unsloth/Qwen3-4B-GGUF', hub: 'hf' })
    expect(normalizeRepoInput('https://hf.co/google/gemma-4-E2B-it-qat-q4_0-gguf?x=1')).toEqual({ repo: 'google/gemma-4-E2B-it-qat-q4_0-gguf', hub: 'hf' })
    expect(normalizeRepoInput(' https://modelscope.cn/models/Qwen/Qwen3-0.6B-GGUF/files ')).toEqual({ repo: 'Qwen/Qwen3-0.6B-GGUF', hub: 'modelscope' })
    expect(normalizeRepoInput('https://hub.docker.com/r/ai/gemma3')).toEqual({ repo: 'ai/gemma3', hub: 'docker' })
  })
  it('leaves plain ids and unknown text alone', () => {
    expect(normalizeRepoInput('unsloth/Qwen3-4B-GGUF')).toEqual({ repo: 'unsloth/Qwen3-4B-GGUF', hub: null })
    expect(normalizeRepoInput('https://huggingface.co/unsloth')).toEqual({ repo: 'https://huggingface.co/unsloth', hub: null })
    expect(normalizeRepoInput('docker.io/ai/gemma3')).toEqual({ repo: 'docker.io/ai/gemma3', hub: null })
  })
})
