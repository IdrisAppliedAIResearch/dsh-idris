import { describe, expect, it } from 'vitest'
import { isSubAgentModel, withoutSubAgentModels } from '../src/client/subagent-model.ts'

describe('isSubAgentModel', () => {
  it.each([
    ['qwen4-35b-a3b-subagent', 'Qwen4-35B-A3B NVFP4'],
    ['muse-glimmer-subagent', 'Muse Glimmer 1.5 30B NVFP4'],
    ['qwen4-35b-a3b', 'Qwen4-35B-A3B NVFP4 sub-agent mode (ceiling)'],
    ['muse-glimmer', 'Muse Glimmer 1.5 30B NVFP4 SubAgent'],
    ['sub_agent', 'Model'],
    ['sub agent', 'Model'],
    ['provider/subagent', 'Model'],
    ['model', 'Sub-agent'],
    ['subagent-model', 'Model'],
    ['my-subagent-runner', 'Model'],
  ])('flags %s / %s', (id, name) => {
    expect(isSubAgentModel({ id, name })).toBe(true)
  })

  it.each([
    ['qwen3.8-flash-next', 'Qwen3.8-Flash-Next NVFP4-DQ6_K'],
    ['deepseek-v4.1-flash-1214', 'DeepSeek-V4.1-Flash-1214'],
    ['subagentless', 'Model'],
    ['subagents', 'Model'],
    ['sub-agentish', 'Model'],
    ['plain-model', 'Sub agency'],
  ])('leaves %s / %s visible', (id, name) => {
    expect(isSubAgentModel({ id, name })).toBe(false)
  })
})

describe('withoutSubAgentModels', () => {
  it('filters each group, drops empty groups, keeps order and does not mutate the input', () => {
    const groups = [
      {
        id: 'local', name: 'Local llama-swap',
        models: [
          { id: 'qwen4-35b-a3b', name: 'Qwen4-35B-A3B NVFP4' },
          { id: 'qwen4-35b-a3b-subagent', name: 'Qwen4-35B-A3B NVFP4 sub-agent mode (ceiling)' },
          { id: 'qwen3.8-flash-next', name: 'Qwen3.8-Flash-Next NVFP4-DQ6_K' },
        ],
      },
      {
        id: 'subagents-only', name: 'Only variants',
        models: [{ id: 'muse-glimmer-subagent', name: 'Muse glimmer sub-agent' }],
      },
      {
        id: 'muse', name: 'Muse',
        models: [
          { id: 'muse-glimmer-1.5-30b', name: 'Muse Glimmer 1.5 30B NVFP4' },
          { id: 'muse-glimmer-subagent', name: 'Muse Glimmer 1.5 30B NVFP4 sub-agent mode (232K ceiling)' },
        ],
      },
    ]
    const snapshot = JSON.stringify(groups)
    const filtered = withoutSubAgentModels(groups)
    expect(filtered.map(group => group.id)).toEqual(['local', 'muse'])
    expect(filtered[0]?.models.map(model => model.id)).toEqual(['qwen4-35b-a3b', 'qwen3.8-flash-next'])
    expect(filtered[1]?.models.map(model => model.id)).toEqual(['muse-glimmer-1.5-30b'])
    expect(JSON.stringify(groups)).toBe(snapshot)
  })
})
