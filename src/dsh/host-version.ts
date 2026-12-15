import manifest from '../../package.json' with { type: 'json' }

/**
 * The exact DSH release SuperHub is built and accepted against. Native modules loaded from the host's private
 * packages (file tools, patch preview, MCP manager, Codex adapter) must carry this same version.
 */
export const DSH_HOST: string = manifest.engines.dsh
