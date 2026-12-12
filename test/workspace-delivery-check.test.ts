import {describe, expect, it} from 'vitest'
import {deliveryPreview, deliveryTerms} from '../src/dsh/workspace-delivery-check.ts'

describe('交付硬条件', () => {
  it('仅从明确的交付要求识别文件、附件和配图', () => {
    expect(deliveryTerms('阅读输入.md，回答问题，无需提交文件，配图可选')).toEqual({file:false, image:false, names:new Set()})
    expect(deliveryTerms('请提交一份名为报告.md的验收文件，另存为「摘要.txt」，必须包含截图')).toEqual({
      file:false, image:true, names:new Set(['报告.md', '摘要.txt']),
    })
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
