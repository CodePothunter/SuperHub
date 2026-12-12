import {describe, expect, it} from 'vitest'
import {deliveryPreview, deliveryTerms} from '../src/dsh/workspace-delivery-check.ts'

describe('交付硬条件', () => {
  it('仅从明确的交付要求识别文件、附件和配图', () => {
    expect(deliveryTerms('阅读输入.md，回答问题，无需提交文件，配图可选')).toEqual({file:false, images:0, names:new Set()})
    expect(deliveryTerms('请提交一份名为报告.md的验收文件，另存为「摘要.txt」，必须包含截图')).toEqual({
      file:false, images:1, names:new Set(['报告.md', '摘要.txt']),
    })
    expect(deliveryTerms('请分析截图并直接回复').images).toBe(0)
    expect(deliveryTerms('写一份带图的技术分析，请另两位成员独立核实，最后只交一版').images).toBe(1)
    expect(deliveryTerms('阅读带图的技术分析并回答问题').images).toBe(0)
    expect(deliveryTerms('请附上两张截图').images).toBe(2)
    expect([...deliveryTerms('提交甲.md、乙.txt').names]).toEqual(['甲.md', '乙.txt'])
    expect(deliveryTerms('请交付一份可阅读的文件').file).toBe(true)
  })
  it('长正文保留末尾，并标明核查范围', () => {
    const preview = deliveryPreview('开始' + '内容'.repeat(5000) + '尾注：未通过', 6000)
    expect(preview).toContain('开始')
    expect(preview).toContain('核查不完整')
    expect(preview).toContain('尾注：未通过')
    expect(preview.length).toBeLessThanOrEqual(6000)
  })
})
