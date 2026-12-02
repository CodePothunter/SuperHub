import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { hasMutationObject, isWorkspaceIndex } from '../src/client/workspace-v2-response.ts'
import { WORKSPACE_COLORS } from '../src/core/workspace-colors.ts'
import type { V2Delegation, V2Workspace } from '../src/core/workspace-v2.ts'
import { mutationKey, workspaceBoardFile, WorkspaceV2Store } from '../src/dsh/workspace-v2-store.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose() })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'superhub-workspace-colors-'))
  cleanup.push(() => rmSync(root, {recursive:true, force:true}))
  const open = (scope = 'colors', rosterGroups = false) => {
    const store = new WorkspaceV2Store(root, scope, 40, {rosterGroups})
    cleanup.push(() => store.dispose())
    return store
  }
  return {root, open}
}

function create(store: WorkspaceV2Store, requestId: string, name = requestId, fromLiaison = false) {
  const body = {requestId, name}
  const path = fromLiaison ? ['liaison','workspace-create'] : ['v2','workspaces']
  return store.createWorkspace(mutationKey(path, body), body, fromLiaison)
}

it.each([false, true])('uses one color allocation for the form, liaison and personal workspace (roster groups %s)', rosterGroups => {
  const {open} = fixture()
  const store = open('colors', rosterGroups)
  const form = create(store, 'form', '表单创建')
  const liaison = create(store, 'liaison', '接口人创建', true)
  expect(liaison.outcome).toBe('created')
  expect(create(store, 'liaison', '接口人创建', true)).toEqual(liaison)
  expect(create(store, 'liaison-reuse', '接口人创建', true)).toEqual({workspace:liaison.workspace,outcome:'existing'})

  const first = store.assign('first-order', '请整理第一份简报')
  expect(first.workspace).toMatchObject({name:'我的交办',color:'blue'})
  expect(store.assign('first-order', '请整理第一份简报').workspace).toEqual(first.workspace)
  expect(store.assign('second-order', '请整理下一份简报').workspace).toEqual(first.workspace)
  expect(store.list().map(row => [row.id,row.color])).toEqual([
    [form.workspace.id,'indigo'], [liaison.workspace.id,'teal'], [first.workspace.id,'blue'],
  ])
})

it('uses each preset before sharing a color and counts usage by brain', () => {
  const {open} = fixture(), store = open()
  const batch = Array.from({length:WORKSPACE_COLORS.length + 2}, (_, i) => create(store, `project-${i}`).workspace.color)
  expect(batch).toEqual([...WORKSPACE_COLORS, 'indigo', 'teal'])
  expect(create(open('other-colors'), 'other-project').workspace.color).toBe('indigo')
})

it('backfills in date and ID order, keeps archived workspaces and preserves old receipts', () => {
  const {root,open} = fixture(), store = open()
  const {workspace: reserved} = create(store, 'preserved')
  const {workspace: old} = create(store, 'old-create', '旅行计划')
  const legacy = store.assign('legacy-order', '旧版交办')
  const file = join(root, workspaceBoardFile('colors'))
  const board = JSON.parse(readFileSync(file, 'utf8')) as {
    workspaces: V2Workspace[]
    delegations: (V2Delegation & {legacyTicketId?: string})[]
    receipts: Record<string, {result:{workspace:V2Workspace}}>
  }
  const tie = {name:'旧项目',goal:'',owner:'我',createdAt:'2026-11-21T00:00:00Z'}
  const earlier = board.workspaces[1]!
  earlier.createdAt = '2026-11-20T00:00:00Z'
  delete earlier.color
  delete earlier.icon
  delete earlier.iconMode
  delete board.receipts['req-old-create']!.result.workspace.color
  board.workspaces.unshift({...tie,id:'old-z',archivedAt:'2026-11-22T00:00:00Z'},{...tie,id:'old-a'})
  board.delegations[0]!.legacyTicketId = 'T-1'
  store.dispose()
  writeFileSync(file, JSON.stringify(board))

  const reopened = open()
  expect(reopened.list()).toMatchObject([
    {id:'old-z',color:'rose',archivedAt:'2026-11-22T00:00:00Z'}, {id:'old-a',color:'violet'},
    {id:reserved.id,color:'indigo'}, {id:old.id,color:'teal',icon:'travel',iconMode:'auto'}, {id:legacy.workspace.id,color:'blue'},
  ])
  expect(create(reopened, 'old-create', '旅行计划').workspace).not.toHaveProperty('color')
  expect(reopened.view(legacy.workspace.id).orders).toEqual([])
  const saved = readFileSync(file, 'utf8')
  expect(JSON.parse(saved)).toMatchObject({workspaces:reopened.list(),delegations:[{id:legacy.delegation.id,legacyTicketId:'T-1'}]})
  expect(open().list()).toEqual(reopened.list())
  expect(readFileSync(file, 'utf8')).toBe(saved)
})

it('accepts older response and receipt shapes and validates the color enum when present', () => {
  const workspace = {id:'legacy',name:'旧工作区',goal:'',owner:'我',createdAt:'2026-11-20T00:00:00Z'}
  const scoped = (properties: object) => ({scope:'colors',...properties})
  expect(isWorkspaceIndex(scoped({workspaces:[workspace,{...workspace,color:'olive'}]}))).toBe(true)
  expect(isWorkspaceIndex(scoped({workspaces:[{...workspace,color:'__proto__'}]}))).toBe(false)
  const receipt = (row: object) => hasMutationObject(scoped({workspace:row}), '/v2/workspaces/legacy/edit')
  expect(receipt(workspace)).toBe(true)
  expect(receipt({...workspace,color:'amber'})).toBe(true)
  expect(receipt({...workspace,color:'#ff0000'})).toBe(false)
})
