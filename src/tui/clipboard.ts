import { spawn } from 'node:child_process'
import { L } from '../core/i18n.ts'

function pipe(cmd: string, args: string[], input: string | Buffer): Promise<boolean> {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    p.on('error', () => resolve(false))
    // wl-copy and xclip keep running to serve the clipboard; success shows quickly.
    const t = setTimeout(() => {
      p.unref()
      resolve(true)
    }, 400)
    p.on('exit', c => {
      clearTimeout(t)
      resolve(c === 0)
    })
    p.stdin.on('error', () => {})
    p.stdin.end(input)
  })
}

export interface ClipboardEnv {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  /** Sends an escape sequence to the terminal. */
  write(s: string): void
  pipe?: typeof pipe
}

/** Copies text and says which way was used. */
export async function copyText(text: string, o: ClipboardEnv): Promise<string> {
  const { env } = o
  const send = o.pipe ?? pipe
  const ways: string[] = []
  const osc = () => {
    const seq = `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`
    // tmux only forwards the sequence when wrapped.
    o.write(env.TMUX ? `\x1bPtmux;${seq.replaceAll('\x1b', '\x1b\x1b')}\x1b\\` : seq)
    ways.push('OSC 52')
  }
  if (env.SSH_TTY || env.SSH_CONNECTION) osc()
  else if (o.platform === 'darwin' ? await send('pbcopy', [], text) : o.platform === 'win32' ? await send('clip.exe', [], Buffer.from(`\uFEFF${text}`, 'utf16le')) : env.WSL_DISTRO_NAME ? await send('clip.exe', [], Buffer.from(`\uFEFF${text}`, 'utf16le')) : (env.WAYLAND_DISPLAY && (await send('wl-copy', [], text))) || (env.DISPLAY && ((await send('xclip', ['-selection', 'clipboard'], text)) || (await send('xsel', ['-ib'], text))))) ways.push(L('系统剪贴板', 'system clipboard'))
  else osc()
  if (env.TMUX && (await send('tmux', ['load-buffer', '-'], text))) ways.push('tmux buffer')
  return ways.join(' + ')
}
