/** Single source of truth for every user-visible product identifier. */
export const BRAND = {
  name: 'Hesperix',
  command: 'hesperix',
  npmPackage: 'hesperix',
  configDir: '.hesperix',
  envPrefix: 'HESPERIX',
  mode: { name: 'supercode', mark: '≋', fallbackMark: '~' },
} as const

export const env = (name: string): string | undefined => process.env[`${BRAND.envPrefix}_${name}`]
