import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { archiveWorkforceFiles, collectWorkforceFiles } from '../src/dsh/workforce-delivery.ts'
import { MAX_WORKFORCE_FILE_BYTES, validateFiles } from '../src/dsh/workforce-files.ts'
import { readKeptGroupFile } from '../src/dsh/workspace-group-files.ts'

const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path,{recursive:true,force:true})
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(),'workforce-delivery-'))
  roots.push(root)
  const project = join(root,'project'), archive = join(root,'archive')
  mkdirSync(project)
  mkdirSync(archive)
  const source = (text:string) => ({kind:'message' as const,memberCallId:'c1',speakerId:'engineer',author:'工程师',text})
  return {root,project,archive,source}
}

describe('节点交付快照', () => {
  it('只选最终回复显式链接，按路径去重，按原始 UTF-8 字节归档，不读取配图或中心同名文件', () => {
    const {project,archive,source} = fixture()
    const value = '# 初稿\r\n![图](evidence.png)\n![图](chief-attachment:local)'
    mkdirSync(join(project,'docs'))
    const path = 'docs/分析 1.md'
    writeFileSync(join(project,path), value)
    for (const name of ['example.txt','reference.txt','img.txt','ignored.md']) writeFileSync(join(project,name),'unrelated')
    const text = ['[分析](<docs/分析 1.md>) [同一份](./docs/分析%201.md)', '[网站](https://example.com/ignored.md)',
      '`[示例](example.txt)` ![配图](img.txt) [引用][id]', '', '[id]: reference.txt', '', '```', '[代码](ignored.md)', '```'].join('\n')
    const result = collectWorkforceFiles(text,project)
    expect(result).toEqual({files:[{path,name:'分析',data:Buffer.from(value).toString('base64'),sha256:createHash('sha256').update(value).digest('hex')}]})
    expect(validateFiles(result.files)).toEqual(result.files)
    writeFileSync(join(project,path),'已更新')
    mkdirSync(join(archive,'docs'))
    writeFileSync(join(archive,path),'不可读取的中心文件')
    const saved = archiveWorkforceFiles(archive,result.files!,source(text))
    expect(saved.attachments).toMatchObject([{path,name:'分析',size:Buffer.byteLength(value)}])
    const version = saved.attachments![0]!.version!
    expect(readKeptGroupFile(archive,version)).toEqual({format:'markdown',content:value})
    expect(archiveWorkforceFiles(archive,result.files!,source(text))).toEqual(saved)
    expect(readdirSync(join(archive,'results'))).toEqual([version+'.json'])
    expect(JSON.stringify(saved)).not.toContain(project)
  })

  it('拒绝上级、绝对路径、隐藏目录、敏感文件、符号或硬链接、不可读文件和非正文数据', () => {
    const {root,project} = fixture()
    const outside = join(root,'outside.md')
    writeFileSync(outside,'private')
    mkdirSync(join(project,'.hidden'))
    for (const name of ['.hidden/report.md','credentials.txt','api-key.md','.env.txt','unlinked.md']) {
      writeFileSync(join(project,name),'private')
    }
    linkSync(outside,join(project,'hard.md'))
    symlinkSync(outside,join(project,'soft.md'))
    symlinkSync(root,join(project,'parent'))
    writeFileSync(join(project,'binary.txt'),Buffer.of(0x00))
    writeFileSync(join(project,'broken.md'),Buffer.of(0xff))
    const text = [outside,'../outside.md','%2e%2e/outside.md','%252e%252e/outside.md','..%5Coutside.md',
      'soft.md','hard.md','parent/outside.md','credentials.txt','.hidden/report.md','api-key.md','.env.txt',
      'missing.md','binary.txt','broken.md','file:///outside.md','C:/windows.txt'].map(path=>'[附件]('+path+')').join(' ')
    const result = collectWorkforceFiles(text,project)
    expect(result.files).toBeUndefined()
    expect(result.deliveryIssues?.length).toBeGreaterThan(0)
    expect(JSON.stringify(result)).not.toMatch(/private|outside|credentials|api-key|workforce-delivery-/)
  })

  it('限制每份、每次总量和件数，保留可交付的正文', () => {
    const {project} = fixture()
    const links = Array.from({length:13},(_,i)=>{
      writeFileSync(join(project,i+'.txt'),'正文')
      return '[正文]('+i+'.txt)'
    })
    const many = collectWorkforceFiles(links.join(' '),project)
    expect(many.files).toHaveLength(12)
    expect(many.deliveryIssues).toBeDefined()
    for (let i=0;i<6;i++) writeFileSync(join(project,i+'.txt'),'a'.repeat(MAX_WORKFORCE_FILE_BYTES+(i===0 ? 1 : 0)))
    const large = collectWorkforceFiles(links.slice(0,6).join(' '),project)
    expect(validateFiles(large.files).map(f=>f.path)).toEqual(['1.txt','2.txt','3.txt','4.txt'])
    expect(large.deliveryIssues).toBeDefined()
  })

  it('中心只接收同一回话中同名、同路径、摘要匹配的版本，损坏或未声明的快照不入库', () => {
    const {project,archive,source} = fixture()
    writeFileSync(join(project,'ready.htm'),'<p>完成</p>')
    const text='[预览](ready.htm)'
    const [file] = collectWorkforceFiles(text,project).files!
    for (const patch of [{path:'../ready.htm'}, {path:'other.htm'}, {name:'未声明'}, {data:'YWJj'}]) {
      expect(archiveWorkforceFiles(archive,[{...file!,...patch}],source(text))).toMatchObject({attachments:[],deliveryIssues:expect.any(Array)})
    }
    expect(archiveWorkforceFiles(archive,[file!],source('只回复文字')).attachments).toEqual([])
    expect(readdirSync(archive)).toEqual([])
    const accepted=archiveWorkforceFiles(archive,[file!],source(text))
    expect(readKeptGroupFile(archive,accepted.attachments![0]!.version!)).toEqual({format:'html',content:'<p>完成</p>'})
  })
})
