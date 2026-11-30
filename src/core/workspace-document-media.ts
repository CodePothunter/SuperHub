export const DOCUMENT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type DocumentImageType = typeof DOCUMENT_IMAGE_TYPES[number]
export const DOCUMENT_IMAGE_REFS = 12
export const DOCUMENT_IMAGE_HREF_LIMIT = 2048
export const DOCUMENT_ASSET_ID = /^[a-f0-9]{64}$/

export interface V2DocumentAsset {
  /** Exact `image` token href in the delivered Markdown. */
  href: string
  /** Digest of the immutable bytes, meaningful only in a verified document manifest. */
  id: string
  type: DocumentImageType
}

export function isV2DocumentMedia(value: unknown): value is V2DocumentAsset[] {
  if (!Array.isArray(value) || !value.length || value.length > DOCUMENT_IMAGE_REFS) return false
  const links = new Set<string>()
  return value.every((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const {href, id, type} = entry as Record<string, unknown>
    if (typeof href !== 'string' || !href || href.length > DOCUMENT_IMAGE_HREF_LIMIT || links.has(href)
      || typeof id !== 'string' || !DOCUMENT_ASSET_ID.test(id) || !DOCUMENT_IMAGE_TYPES.some(allowed => allowed === type)) return false
    links.add(href)
    return true
  })
}
