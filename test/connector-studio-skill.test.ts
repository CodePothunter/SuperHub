import { describe, expect, it, vi } from 'vitest'
import { createConnectorSkills } from '../src/dsh/connector-studio-skill.ts'
import type { HostContext, StudioSkillRegistry, StudioSkillSummary } from '../src/dsh/ports.ts'

const directory = '/owner/connector-workspace'
const projectSkill = {
  name: 'research-notes',
  description: 'Search and organize notes.',
  provider: 'filesystem',
  source: 'project-dsh',
  path: '/owner/project/.dsh/skills/research-notes/SKILL.md',
  resourceBase: { kind: 'directory', path: '/owner/project/.dsh/skills/research-notes' },
  invocation: { userInvocable: true, modelInvocable: true },
} as const satisfies StudioSkillSummary
const content = 'Use the attached MCP search capability. Preserve confirmed business content.'

function fixture(initial = { ...projectSkill, content } as StudioSkillSummary & { content: string }) {
  let skill = initial
  const list: StudioSkillSummary[] = [projectSkill, {
    ...projectSkill, name: 'human-only', invocation: { userInvocable: true, modelInvocable: false },
  }, {
    ...projectSkill, name: 'model-only', invocation: { userInvocable: false, modelInvocable: true },
  }]
  const snapshot = vi.fn<StudioSkillRegistry['snapshot']>(async () => ({ complete: false, skills: list }))
  const get = vi.fn<StudioSkillRegistry['get']>(async () => skill)
  const host = { get: (name: string) => name === 'skills' ? { snapshot, get } : undefined } as Pick<HostContext, 'get'>
  return { host, snapshot, get, list, change: (next: typeof initial) => { skill = next } }
}

describe('native connector skills', () => {
  it('offers invocable catalog metadata without loading bodies or exposing private resource paths', async () => {
    const native = fixture()
    const result = await createConnectorSkills(native.host).list(directory)
    expect(result).toEqual({
      available: true, complete: false, skills: [{
        name: projectSkill.name, source: projectSkill.provider, description: projectSkill.description,
        selection: expect.stringMatching(/^[a-f0-9]{64}$/),
      }],
    })
    expect(native.snapshot).toHaveBeenCalledWith({ cwd: directory, signal: expect.any(AbortSignal) })
    expect(native.get).not.toHaveBeenCalled()
  })

  it('pins the current native body while preserving the pin across adapter recreation', async () => {
    const native = fixture()
    const adapter = createConnectorSkills(native.host)
    const [choice] = (await adapter.list(directory)).skills
    const pin = await adapter.confirm(directory, choice!)
    expect(pin).toEqual({ name: projectSkill.name, source: projectSkill.provider, revision: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(pin.revision).not.toBe(choice!.selection)
    expect(native.get).toHaveBeenCalledWith(projectSkill.name, { cwd: directory, signal: expect.any(AbortSignal) })
    expect(await createConnectorSkills(native.host).load(directory, pin)).toEqual({
      name: projectSkill.name, source: projectSkill.provider, content,
    })

    native.change({ ...projectSkill, content: 'Rewritten instructions.' })
    await expect(adapter.load(directory, pin)).rejects.toMatchObject({ status: 409 })
    native.change({ ...projectSkill, content, invocation: { userInvocable: true, modelInvocable: false } })
    await expect(adapter.load(directory, pin)).rejects.toMatchObject({ status: 409 })
  })

  it('requires a fresh owner choice when a same-named definition wins from a different source', async () => {
    const native = fixture()
    const adapter = createConnectorSkills(native.host)
    const [choice] = (await adapter.list(directory)).skills
    const pin = await adapter.confirm(directory, choice!)
    const replacement = { ...projectSkill, path: '/owner/another-project/.dsh/skills/research-notes/SKILL.md', content }
    native.change(replacement)
    native.list[0] = replacement

    await expect(adapter.confirm(directory, choice!)).rejects.toMatchObject({ status: 409 })
    await expect(adapter.load(directory, pin)).rejects.toMatchObject({ status: 409 })
    const [fresh] = (await adapter.list(directory)).skills
    expect((await adapter.confirm(directory, fresh!)).revision).not.toBe(pin.revision)
  })

  it('distinguishes an unavailable registry and discards results after the calling scope cancels', async () => {
    const unavailable = createConnectorSkills({ get: () => undefined })
    expect(unavailable.available).toBe(false)
    expect(await unavailable.list(directory)).toEqual({ available: false, complete: false, skills: [] })
    await expect(unavailable.confirm(directory, { name: projectSkill.name, selection: 'a'.repeat(64) }))
      .rejects.toMatchObject({ status: 503 })

    const native = fixture()
    native.snapshot.mockImplementationOnce(() => new Promise(() => {}))
    const callingScope = new AbortController()
    const pending = createConnectorSkills(native.host).list(directory, callingScope.signal)
    const cancelled = new Error('connector workspace closed')
    callingScope.abort(cancelled)
    await expect(pending).rejects.toBe(cancelled)
  })

  it('keeps provider exception details out of public failure responses', async () => {
    const native = fixture()
    native.get.mockRejectedValueOnce(new Error('/private/provider failure detail'))
    const adapter = createConnectorSkills(native.host)
    const [choice] = (await adapter.list(directory)).skills
    await expect(adapter.confirm(directory, choice!)).rejects.toMatchObject({
      status: 503, message: '暂时无法读取 DSH Skill，请稍后重试。',
    })
  })
})
