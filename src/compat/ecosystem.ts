import type { Config } from '../core/config.ts'
import type { Workspace } from '../core/workspace.ts'
import { type Hook, parseHooks } from '../hooks/index.ts'
import { loadServers, type ServerConfig } from '../mcp/config.ts'
import { loadSkills, type Skill } from '../skills/index.ts'
import { type AgentDef, loadAgents } from './agents.ts'
import { type CommandDef, loadCommands } from './commands.ts'
import { type Instruction, loadInstructions } from './instructions.ts'
import { loadSettings, type Settings } from './settings.ts'
import { type Place, Report } from './sources.ts'

/** What installed plugins add. */
export interface PluginParts {
  skills: Place[]
  agents: Place[]
  commands: Place[]
  servers: ServerConfig[]
  hooks: Hook[]
}
export const NO_PLUGINS: PluginParts = { skills: [], agents: [], commands: [], servers: [], hooks: [] }

export interface Ecosystem {
  report: Report
  instructions: Instruction[]
  settings: Settings[]
  skills: Map<string, Skill>
  agents: Map<string, AgentDef>
  commands: Map<string, CommandDef>
  servers: ServerConfig[]
  hooks: Hook[]
}

/** Reads everything that other agents' files and our own offer. Starts nothing. */
export function loadEcosystem(ws: Workspace, config: Config, report: Report, plugins: PluginParts): Ecosystem {
  const settings = loadSettings(ws, report)
  const hooksOff = settings.some(s => s.hooksOff)
  if (hooksOff) report.info('settings', 'disableAllHooks is set: no hooks run')
  const hooks = hooksOff
    ? []
    : [
        ...parseHooks(config.hooks, { source: '~/.hesperix/config.json', scope: 'user' }, report),
        ...settings.flatMap(s => parseHooks(s.hooks, { source: s.file, scope: s.scope }, report)),
        ...plugins.hooks,
      ]
  return {
    report, settings, hooks,
    instructions: loadInstructions(ws, report),
    skills: loadSkills(ws, plugins.skills, report),
    agents: loadAgents(ws, plugins.agents, report),
    commands: loadCommands(ws, plugins.commands, report),
    servers: loadServers(ws.root, plugins.servers, report),
  }
}
