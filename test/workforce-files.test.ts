import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { isWorkforcePath, MAX_WORKFORCE_FILE_BYTES, validateFiles, validateInputs } from '../src/dsh/workforce-files.ts'

function encoded(bytes: Buffer) {
  return {data:bytes.toString('base64'),sha256:createHash('sha256').update(bytes).digest('hex')}
}
const material = {id:'file-1',name:'原始记录.csv',kind:'file',bytes:4,...encoded(Buffer.from('test'))}
const result = {name:'正文',path:'docs/报告.md',...encoded(Buffer.from('原始记录'))}

it('只允许附件公开字段和经过核对的字节，保留有序的授权历史及同名修订', () => {
  const historical = {...material,id:'file-2',readOnly:true}
  expect(validateInputs([{...material,path:'/private',receiptId:'native'},historical])).toEqual([material,historical])
  expect(validateFiles([{...result,author:'owner',hostPath:'/private'}])).toEqual([result])
  for (const invalid of [
    {...material,bytes:1}, {...material,sha256:'000'}, {...material,id:'../../file'}, {...material,readOnly:'false'},
    {...material,kind:'image',mediaType:'text/plain'}, {...material,data:material.data + '\n'}, {...material,name:'secret/file'},
  ]) expect(() => validateInputs([invalid])).toThrow()
  expect(() => validateInputs([material,material])).toThrow()
})

it('拒绝绝对路径、编码穿越、隐藏文件、非文稿和伪造的文稿', () => {
  for (const path of ['../a.md','..\\a.md','%2e%2e/a.md','x%2fa.md','file:///x.md','/x.md','C:/x.md','C:\\x.md',
    'a//b.md','./docs.md','.env.md','sub/.hidden/a.md','a\0.md','a.md#b.md','~/doc.md','x.jpg','a?b.md']) {
    expect(isWorkforcePath(path),path).toBe(false)
  }
  for (const path of ['报告.htm','project/A.HTML','文件夹/结果.txt','notes.md']) expect(isWorkforcePath(path)).toBe(true)
  for (const invalid of [
    {...result,sha256:'x'}, {...result,data:result.data.slice(1)}, {...result,name:'..'}, {...result,path:'../doc.md'},
    {...result,...encoded(Buffer.from([255]))}, {...result,...encoded(Buffer.from([0]))},
  ]) expect(() => validateFiles([invalid])).toThrow()
  expect(() => validateFiles([result,result])).toThrow()
})

it('按解码后的字节限制单件、总量和份数，base64 相同长度的超限字节仍拒绝', () => {
  const files = Array.from({length:13},(_,i) => ({...result,path:i+'.md'}))
  expect(validateFiles(files.slice(0,12))).toHaveLength(12)
  expect(() => validateFiles(files)).toThrow()
  expect(() => validateInputs(files.map((_,i)=>({...material,id:'id'+i})))).toThrow()
  const large = {...result,...encoded(Buffer.alloc(MAX_WORKFORCE_FILE_BYTES,65))}
  const over = {...result,...encoded(Buffer.alloc(MAX_WORKFORCE_FILE_BYTES + 1,65))}
  expect(large.data.length).toBe(over.data.length)
  expect(() => validateFiles([over])).toThrow()
  const batch = Array.from({length:4},(_,i)=>({...large,path:i+'.md'}))
  expect(validateFiles(batch)).toHaveLength(4)
  expect(() => validateFiles([...batch,result])).toThrow()
  const inputs = batch.map((file,i)=>({...material,id:'id'+i,bytes:MAX_WORKFORCE_FILE_BYTES,data:file.data,sha256:file.sha256}))
  expect(validateInputs(inputs)).toHaveLength(4)
  expect(() => validateInputs([...inputs,material])).toThrow()
})
