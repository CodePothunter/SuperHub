/** Canonicalise an already isolated party label. Retain the entire identifier:
 * 甲乙 is not 甲, and a role on its own is not a supplier. */
const role = /供应商|厂商|商家|供方|卖家|公司/
const boundary = new RegExp('^(?:'+role.source+'):?|(?:'+role.source+')$','g')
const code=/^(?:[甲乙丙丁戊己庚辛壬癸]|[A-Z][A-Za-z0-9-]{0,31})$/
export const hasSupplierRole=(text:string)=>role.test(text)
export function supplierName(raw:string) {
  return raw.normalize('NFKC').trim().replace(/\s+/g,'').replace(/[:的]+$/,'')
    .replace(boundary,'').replace(/[:的]+$/,'')
}

/** The host can bind an explicit role or a short party identifier. A named
 * possessive without a role needs the reader's semantic attribution as well.
 * null denotes a specified but unresolved target, undefined no constraint. */
export function supplierTarget(prefix:string,proposed?:string): string | null | undefined {
  const phrase=prefix.normalize('NFKC').replace(/\s+/g,'')
    .replace(/^(?:请|问|把|将|帮我|麻烦|需要|只要|必须|重新|补充|列出|列明|写出|报出|给出|提供|告知|告诉我|核实|确认|查询|查|一下|展示|整理|查看|汇报|关于|比较|对比|等待?|已(?:经)?(?:核实|确认)的?)+/,'')
    .replace(/^的/,'')
    .replace(/^下(?:个)?(?:季度|月|周|期|年度)的?/,'')
    .replace(/(?:已(?:经)?(?:核实|确认)的?|有效|含税|含运费|含配送费|包邮)+$/,'')
  const mark=role.exec(phrase)
  // A label immediately after the role is intact even if the request verb
  // is unfamiliar. Never truncate a second explicit label to get a match.
  const tail=mark && supplierName(phrase.slice(mark.index))
  const name=mark && tail && code.test(tail) && !code.test(phrase.slice(0,mark.index)) && !/[或与和、]/.test(phrase.slice(0,mark.index))
    ? tail : supplierName(phrase)
  if (!name || /^(?:本|当|新|最新|实际|有效|最终|所有|各|一个|一份)$/.test(name)) return
  const tagged=role.test(phrase)
  const possessive=phrase.endsWith('的')
  const parts=name.split(/和|与|及/)
  const list=parts.length>1 && parts.every(part=>code.test(part))
  if (!tagged && !code.test(name) && !possessive && !list) return
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(name) ||
    list || /或|以及|分别|指定|上述|待定|\.{3}/.test(name) ||
    /^(?:该|某|此|这家|那家|原|同一|前述|之前)$/.test(name) || role.test(name)) return null
  return tagged || code.test(name) || proposed===name ? name : null
}
