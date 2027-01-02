import { secureFile, readJson, userDir, writeJson } from './paths.ts'
import type { Lang } from './i18n.ts'

export interface ModelRef {
  provider: string
  id: string
}
export const refKey = (m: ModelRef): string => `${m.provider}/${m.id}`

export interface ProviderEntry {
  /** Preset ID, or absent for a custom endpoint. */
  preset?: string
  variant?: string
  params?: Record<string, string>
  name?: string
  baseURL?: string
  protocol?: 'openai' | 'anthropic' | 'claude-agent'
  headers?: Record<string, string>
}
export interface ModelOverride {
  effort?: { levels: string[]; default?: string; canDisable?: boolean }
  context?: number
  maxOutput?: number
  /** USD per million tokens, for vendors that publish none. */
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
}
export type SearchProvider = 'auto' | 'tavily' | 'brave' | 'exa' | 'zhipu' | 'kimi' | 'vendor' | 'off'

export interface Config {
  providers: Record<string, ProviderEntry>
  model?: ModelRef
  effort: Record<string, string>
  aliases: Record<string, string>
  modelOverrides: Record<string, ModelOverride>
  /** Model IDs typed by hand for vendors without a list endpoint. */
  manualModels: Record<string, string[]>
  theme?: 'auto' | 'dark' | 'light'
  language?: Lang
  mouse?: boolean
  animation?: boolean
  modeMark?: string
  thinking?: 'collapsed' | 'expanded' | 'hidden'
  verbs?: { add?: string[]; remove?: string[] }
  search?: { provider?: SearchProvider; exaNoticeShown?: boolean }
  permissions?: { allow?: string[]; deny?: string[]; ask?: string[] }
  supercode?: { concurrency?: number; maxAgents?: number; tokenBudget?: number }
  autoCompact?: boolean
  /** Offer the standard effort ladder to models that declare none. Default on. */
  defaultEffort?: boolean
  /** Context window assumed for models that declare none. Default 262144. */
  defaultContext?: number
  updateCheck?: boolean
  disabledSkills?: string[]
  /** Names of MCP servers switched off in /mcp. */
  disabledMcp?: string[]
  /** Fingerprints of hooks switched off in /hooks. */
  disabledHooks?: string[]
  hooks?: unknown
  /** Environment variable names that child processes may inherit although they hold keys. */
  passEnv?: string[]
}

export const CONFIG_FILE = (): string => userDir('config.json')
const CREDENTIALS = (): string => userDir('credentials.json')

export function loadConfig(): Config {
  const c = readJson<Partial<Config>>(CONFIG_FILE()) ?? {}
  return { ...c, providers: c.providers ?? {}, effort: c.effort ?? {}, aliases: c.aliases ?? {}, modelOverrides: c.modelOverrides ?? {}, manualModels: c.manualModels ?? {} }
}

/** Re-reads the file, applies a change and writes it back, so parallel sessions keep each other's edits. */
export function updateConfig(change: (c: Config) => void): Config {
  const c = loadConfig()
  change(c)
  writeJson(CONFIG_FILE(), c, true)
  return c
}

export type Credentials = Record<string, string>
export function loadCredentials(): Credentials {
  secureFile(CREDENTIALS())
  return readJson<Credentials>(CREDENTIALS()) ?? {}
}
export function saveCredential(name: string, value: string | null): void {
  const c = loadCredentials()
  if (value === null) delete c[name]
  else c[name] = value
  writeJson(CREDENTIALS(), c, true)
}
