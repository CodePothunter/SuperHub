/** Shared limits for each direction of one workforce delivery, before base64 encoding. */
export const WORKFORCE_LIMITS = {count:12, bytes:512 * 1024, total:2 * 1024 * 1024} as const
/** Largest command-gate request. The local hook socket and a node's POST /workforce/check share it: one treatment. */
export const MAX_GATE_REQUEST = 1024 * 1024
