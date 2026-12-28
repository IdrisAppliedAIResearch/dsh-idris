import { describe, expect, it } from 'vitest'
import { isSubAgentModel, withoutSubAgentModels } from '../src/client/subagent-model.ts'

describe('isSubAgentModel', () => {
  it.each([
    [{ id: 'muse-glimmer-subagent', name: 'Muse Glimmer 1.5 30B NVFP4' }, true],
    [{ id: 'qwen4-35b-a3b', name: 'Qwen4-35B-A3B NVFP4 sub-agent mode (ceiling)' }, true],
    [{ id: 'local/sub_agent', name: 'Worker' }, true],
    [{ id: 'worker', name: 'SubAgent Worker' }, true],
    [{ id: 'qwen4-35b-a3b', name: 'Qwen4-35B-A3B NVFP4' }, false],
    [{ id: 'subagent-aware-router', name: 'Router' }, true],
    [{ id: 'worker', name: 'Worker (sub-agent-mode)' }, true],
    [{ id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' }, false],
  ])('classifies %j as %s', (model, expected) => {
    expect(isSubAgentModel(model)).toBe(expected)
  })
})

describe('withoutSubAgentModels', () => {
  it('drops variants and emptied groups without mutating the input', () => {
    const groups = [
      { id: 'local', name: 'Local', models: [
        { id: 'main', name: 'Main' },
        { id: 'main-subagent', name: 'Main sub-agent' },
      ] },
      { id: 'workers', name: 'Workers', models: [{ id: 'w-subagent', name: 'W' }] },
    ]
    expect(withoutSubAgentModels(groups)).toEqual([
      { id: 'local', name: 'Local', models: [{ id: 'main', name: 'Main' }] },
    ])
    expect(groups[0]?.models).toHaveLength(2)
  })
})
