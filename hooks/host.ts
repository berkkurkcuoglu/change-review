// What differs between macOS, Linux and Windows, in one place: where home is, how a tool is found on PATH, where the
// helpers listen, and how text with Windows line ends is read. The module has no Node, so each answer comes from a
// command or from the paths the engine hands over.

import type { EngineInterface } from 'claude-code'

type Engine = EngineInterface

export type Host = {
  /** Windows: paths start with a drive letter or `\\`, PATH lookups use `where`, helpers listen on named pipes. */
  isWindows: boolean
  /** The plugin's own folder, forward slashes. */
  root: string
  /** The plugin's data folder (kept across updates), forward slashes; '' when the engine could not make it. */
  data: string
  /** The person's home folder, forward slashes; '' when nothing said where it is. */
  home: string
}

/** Forward slashes, no trailing slash, and an upper-case drive letter, so one file has one spelling on every OS. */
export const toSlash = (p: string) => p.replace(/\\/g, '/').replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`).replace(/(?<!^[A-Za-z]:|^)\/+$/, '') || '/'

/** Windows line ends read as `\n`, so line rules and line numbers work the same on every OS. */
export const lf = (text: string) => text.replace(/\r\n?/g, '\n')

export const looksWindows = (p: string) => /^[A-Za-z]:[\\/]|^\\\\/.test(p)

let cached: Promise<Host> | null = null

/** The host, worked out once per module load. */
export function host($: Engine): Promise<Host> {
  cached ??= detect($).catch(err => {
    cached = null
    throw err
  })
  return cached
}

/** Forgets the host, for tests that load the module more than once. */
export function resetHost() {
  cached = null
}

async function detect($: Engine): Promise<Host> {
  const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
  const root = toSlash(env.CLAUDE_PLUGIN_ROOT ?? '')
  const data = env.CLAUDE_PLUGIN_DATA ? toSlash(env.CLAUDE_PLUGIN_DATA) : ''
  const cwd = await $.session.cwd().catch(() => '')
  const isWindows = looksWindows(env.CLAUDE_PLUGIN_ROOT ?? '') || looksWindows(cwd)
  return { isWindows, root, data, home: await homeOf($, isWindows, data) }
}

async function firstLine($: Engine, argv: string[]) {
  const r = await $.process.run(argv, { timeoutMs: 10000 }).catch(() => null)
  return r?.exitCode === 0 ? (lf(r.stdout).split('\n').map(l => l.trim()).find(Boolean) ?? '') : ''
}

/** The hook environment may lack HOME, so a command says where it is; the data folder (under ~/.claude) is the last word. */
async function homeOf($: Engine, isWindows: boolean, data: string) {
  const said = isWindows
    ? await firstLine($, ['cmd', '/d', '/s', '/c', 'echo %USERPROFILE%'])
    : (await firstLine($, ['printenv', 'HOME'])) || (await firstLine($, ['sh', '-c', 'echo "$HOME"']))
  if (said && !said.includes('%') && (isWindows ? looksWindows(said) : said.startsWith('/'))) return toSlash(said)
  const fromData = /^(.*?)\/\.claude\//.exec(data)?.[1]
  return fromData ?? ''
}

/** Common install folders the PATH of a GUI-started app may not hold. */
const UNIX_EXTRA = ['/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin']

/**
 * The full path of a command on PATH, '' when there is none. Windows asks `where` and prefers an `.exe` to a
 * `.cmd`/`.bat`; elsewhere `command -v`, then the usual Homebrew folders.
 */
export async function which($: Engine, name: string): Promise<string> {
  const h = await host($)
  if (h.isWindows) {
    const r = await $.process.run(['where', name], { timeoutMs: 10000 }).catch(() => null)
    const found = r?.exitCode === 0 ? lf(r.stdout).split('\n').map(l => l.trim()).filter(Boolean) : []
    const rank = (p: string) => (/\.exe$/i.test(p) ? 0 : /\.(cmd|bat)$/i.test(p) ? 1 : 2)
    const best = [...found].sort((a, b) => rank(a) - rank(b))[0]
    return best ? toSlash(best) : ''
  }
  const onPath = await firstLine($, ['sh', '-c', 'command -v "$1"', 'sh', name])
  if (onPath.startsWith('/')) return onPath
  for (const dir of UNIX_EXTRA) if (await $.fs.exists(`${dir}/${name}`).catch(() => false)) return `${dir}/${name}`
  return ''
}

/**
 * Where a helper listens. Windows: `tcp`, a port on 127.0.0.1 the helper picks, as the engine's fetch reaches no named
 * pipe. Elsewhere a socket under /tmp, short enough for the ~100-character socket path limit; the helper's token keeps
 * other users out. `shared` names the one a checkout's Java helper uses in every session.
 */
export function socketPath(h: Host, kind: string, hash: string, shared: boolean) {
  if (h.isWindows) return 'tcp'
  return `/tmp/change-review-${kind}-${hash}${shared ? '' : `-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`}.sock`
}
