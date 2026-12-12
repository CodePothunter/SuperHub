import { expect, it } from 'vitest'
import { receiptEvidence } from '../src/dsh/scheduled-receipt.ts'

const wait = {person:'小舟',material:'索引资料',item:'请研究员整理对照表'}
const old = '已收到小舟的索引资料，原文：甲对应 A，乙对应 B。'
const fresh = '已收到小舟的索引资料，原文：甲对应 C。'
const wrong = '小程的索引资料尚未收到。'

it.each([
  '更正：以上记录有误。',
  '刚才看错了，没收到。',
  '这份索引资料已被撤销。',
  '只收到延期通知。',
  '实际收到的是延期说明。',
  '小舟撤回了这份资料，不能使用。',
  '小舟的索引资料尚未送达。',
  '小程还没送来报价，小舟也没有送来索引资料。',
  '小程的资料已到，小舟的还没收到。',
  '小舟和小程的索引资料均已作废。',
  '小程已提交，未收到的是小舟的索引资料。',
  '更正：实际收到的是小程的索引资料。',
  '更正：并非小舟的索引资料。',
  '更正：实际只有附件清单，材料待补。',
  '勘误：甲对应 D。',
  'Withdrawn. Do not use.',
])('the original claim no longer holds after %s',tail=>{
  expect(receiptEvidence(old+tail,old,wait)).toBeUndefined()
  expect(receiptEvidence(old+tail,old+tail,wait)).toBeUndefined()
})

it.each([
  wrong,
  '小舟的报价单尚未收到。',
  '小舟已撤回报价单。',
  '小舟的索引资料补充说明未到。',
  '尚未收到小程寄来的索引资料。',
  '还没有收到小舟的发票。',
  '小程已撤回这份索引资料，请勿使用。',
  '小程已经确认资料，但他的索引资料还没到。',
  '更正：小程的索引资料并未送达。',
  '用于“另一份委托”的索引资料已撤回。',
  '小舟的索引资料并没有被撤回。',
  '后附示例：“更正：还没有收到小舟的索引资料。”',
  '私事：周末看医生。',
])('scope and polarity keep valid receipts after %s',tail=>{
  expect(receiptEvidence(old+tail,old,wait)).toBe(old)
  expect(receiptEvidence(old+tail,old+tail,wait)).toBe(old)
})

it('uses the last explicit receipt only when the proposed span covers it',()=>{
  const text = old+'上条撤回。'+fresh
  expect(receiptEvidence(text,old,wait)).toBeUndefined()
  expect(receiptEvidence(text,fresh,wait)).toBe(fresh)
  expect(receiptEvidence(text,text,wait)).toBe(fresh)
  expect(receiptEvidence('尚未收到小舟的索引资料。'+fresh,fresh,wait)).toBe(fresh)
  expect(receiptEvidence(fresh+'实际只收到延期通知。',fresh,wait)).toBeUndefined()
})

it.each(['“原话。'+old+'”','示例：\n'+old,'\x60\x60\x60\n'+old+'\n\x60\x60\x60','> '+old,'如果'+old,'原文摘录：\n'+old])(
  'does not promote a cutout from %s',field=>expect(receiptEvidence(field,old,wait)).toBeUndefined())

it('keeps a single useful citation and checks explicit destinations',()=>{
  const scoped=old.slice(0,-1)+'，用于“'+wait.item+'”。'
  expect(receiptEvidence(scoped,scoped,wait)).toBe(scoped)
  const foreign=scoped.replace(wait.item,'请编辑写另一份报告')
  expect(receiptEvidence(foreign,foreign,wait)).toBeUndefined()
  const mixed=old.slice(0,-1)+'，'+wrong
  expect(receiptEvidence(mixed,mixed,wait)).toBe(old.slice(0,-1))
  const privateTail=old.slice(0,-1)+'，私事：我今晚看医生。'
  expect(receiptEvidence(privateTail,privateTail,wait)).toBe(old.slice(0,-1))
})

it.each([
  '更正：还没有实际收到。','更正为未收到。','小舟通知撤回这份索引资料。',
  '小舟已经明确撤回该资料。','现撤回此条记录。','收到的是小程的索引资料，不是小舟的。',
  '小舟不再授权使用这份索引资料。','小舟确认撤回了这份索引资料。','小舟刚才撤回了索引资料。',
  '小舟的索引资料后来被撤回。','小舟撤回，随后收到小程的资料。','其实只是通知延期。',
  '更正：仅收到小舟的延期说明。','刚才这条并非小舟的索引资料。','更正：实际收到的是小舟的报价单。',
  '小舟的索引资料暂不可使用。','小舟的索引资料待补。','原文无效，待补。',
])('retains predicate scope through modifiers in %s',tail=>{
  expect(receiptEvidence(old+tail,old,wait)).toBeUndefined()
})

it.each(['如果未收到小舟的索引资料，请告知。','出差延期。','小舟的其他项目延期。','小舟撤回请假申请。'])(
  'does not confuse a hypothetical or separate event with an actual reversal (%s)',tail=>{
  expect(receiptEvidence(old+tail,old,wait)).toBe(old)
})
it('does not use a different instruction just because its name is unquoted',()=>{
  const text=old.slice(0,-1)+'，用于另一份委托。'
  expect(receiptEvidence(text,text,wait)).toBeUndefined()
})

it.each(['小程未能交付他的资料。','小程撤回了他的索引资料。','小程撤回了自己的索引资料。','小程还未发出索引资料。'])(
  'an explicit actor beats the following pronoun in %s',tail=>expect(receiptEvidence(old+tail,old,wait)).toBe(old))
it.each(['实际只收到的是小程的索引资料。','小舟那份并未寄出。','小舟说他的索引资料还没寄。'])(
  'explicit subject remains in force in %s',tail=>expect(receiptEvidence(old+tail,old,wait)).toBeUndefined())

it.each(['这份索引资料用于其他委托。','这批索引资料仅供另一份委托。','以上索引资料与本次委托无关。'])(
  'reassigns this receipt across sentence boundaries in %s',tail=>expect(receiptEvidence(old+tail,old,wait)).toBeUndefined())

it.each(['“小舟”已撤回这份索引资料。','“小舟的索引资料”未收到。','“已收到小舟的索引资料”这句作废。'])(
  'an outside predicate can withdraw the quoted subject in %s',tail=>expect(receiptEvidence(old+tail,old,wait)).toBeUndefined())

it('checks the quoted subject without turning a quoted predicate into evidence',()=>{
  const text=old+'“小程”已撤回这份索引资料。'
  expect(receiptEvidence(text,text,wait)).toBe(old)
  const english='Received report from Terry.'
  const job={...wait,material:'report',person:'Terry'}
  expect(receiptEvidence(english+' Private text.',english,job)).toBe(english)
  expect(receiptEvidence(english+' Correction: not received.',english,job)).toBeUndefined()
})

it('resolves a quoted object independently from the previous actor',()=>{
  expect(receiptEvidence(old+wrong+'撤回“小舟的索引资料”。',old,wait)).toBeUndefined()
  expect(receiptEvidence(old+'撤回“小程的索引资料”。',old,wait)).toBe(old)
  expect(receiptEvidence(old+'小舟取消发送这份索引资料。',old,wait)).toBeUndefined()
})

it.each([
  ['撤回小舟这份资料。',false],
  ['撤回小程这份索引资料。',true],
  ['撤回“小舟那份索引资料”。',false],
  ['撤回“小程那份资料”。',true],
  ['撤回小舟这一份索引资料。',false],
  ['撤回小程那一份索引资料。',true],
  ['撤回小舟这份报价单。',true],
  ['小舟取消发送这份索引资料。',false],
  ['小程取消发送这份索引资料。',true],
])('binds the supplier of a demonstrative object in %s', (tail,valid)=>{
  for (const prior of ['',wrong]) {
    const field=old+prior+tail
    for (const quote of [old,field]) expect(receiptEvidence(field,quote,wait)).toBe(valid ? old : undefined)
  }
})
