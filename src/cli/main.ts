import { loadConfig } from '../core/config.ts'
import { detectLang, setLang } from '../core/i18n.ts'
import { setupProxy } from '../core/network.ts'
import { VERSION } from '../version.ts'
import { helpText, parseCli, UsageError } from './args.ts'

async function dispatch(argv: string[]): Promise<number> {
  if (argv.includes('--version') || argv[0] === '-v') {
    process.stdout.write(`${VERSION}\n`)
    return 0
  }
  setLang(detectLang())
  if (argv.includes('--help') || argv[0] === '-h') {
    process.stdout.write(`${helpText()}\n`)
    return 0
  }
  setLang(loadConfig().language ?? detectLang())
  await setupProxy()
  switch (argv[0]) {
    case 'provider':
      return (await import('./provider.ts')).providerCommand(argv.slice(1))
    case 'mcp':
      return (await import('./mcp.ts')).mcpCommand(argv.slice(1))
    case 'plugin':
      return (await import('./plugin.ts')).pluginCommand(argv.slice(1))
    case 'acp':
      return (await import('../acp/server.ts')).acpCommand()
    case 'update':
      return (await import('../core/update.ts')).updateCommand()
    case 'doctor':
      return (await import('./doctor.ts')).doctorCommand()
  }
  const a = parseCli(argv)
  if (a.print || !process.stdout.isTTY || !process.stdin.isTTY) return (await import('./print.ts')).runPrint(a)
  return (await import('../tui/app/start.tsx')).startTui(a)
}

export async function main(): Promise<void> {
  try {
    process.exitCode = await dispatch(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`${e instanceof UsageError || e instanceof Error ? e.message : String(e)}\n`)
    process.exitCode = e instanceof UsageError ? 2 : 1
  }
  // Keep-alive sockets would hold the process open for seconds.
  await new Promise<void>(r => process.stdout.write('', () => r()))
  process.exit()
}
