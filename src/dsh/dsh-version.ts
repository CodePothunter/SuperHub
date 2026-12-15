import superhubManifest from '../../package.json' with { type: 'json' }

/** The one DSH version this build supports; DSH's own packages that SuperHub loads directly must match it. */
export const DSH_VERSION = superhubManifest.engines.dsh
