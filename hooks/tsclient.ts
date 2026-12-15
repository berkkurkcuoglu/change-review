// Talks to the code helpers, each started once per checkout and asked over a Unix socket: tsnav.cjs (the repo's own
// TypeScript) for TS/JS, jdtnav.cjs (jdtls, rooted at that checkout only) for Java.

import type { EngineInterface } from 'claude-code'

type Engine = EngineInterface

export type TsPlace = { path: string; line: number; col: number; text: string; isDefinition: boolean; inLib: boolean }
type Service = { socket: string; ready: Promise<boolean> }

type Kind = 'ts' | 'java'
const services = new Map<string, Service>()
const kindOf = (file: string): Kind | null => (/\.(tsx?|jsx?|mts|cts|mjs|cjs)$/.test(file) ? 'ts' : /\.java$/.test(file) ? 'java' : null)

async function exists($: Engine, path: string) {
  return $.fs.exists(path).catch(() => false)
}

/** Where to load `typescript` from: the repo itself, else the clone a PR worktree belongs to; '' when neither has it. */
async function typescriptHome($: Engine, repo: string): Promise<string> {
  if (await exists($, `${repo}/node_modules/typescript/package.json`)) return repo
  const common = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo, timeoutMs: 10000 }).catch(() => null)
  const clone = common?.exitCode === 0 ? common.stdout.trim().replace(/\/\.git\/?$/, '') : ''
  return clone && (await exists($, `${clone}/node_modules/typescript/package.json`)) ? clone : ''
}

/** jdtls, the newest Lombok in the local Maven repo, and a per-checkout index folder; null when jdtls is not installed. */
async function javaArgs($: Engine, repo: string): Promise<string[] | null> {
  const found = await $.process
    .run(['sh', '-c', 'echo "$HOME"; for p in "$(command -v jdtls)" /opt/homebrew/bin/jdtls /usr/local/bin/jdtls; do [ -x "$p" ] && echo "$p" && break; done; ls -d "$HOME"/.m2/repository/org/projectlombok/lombok/*/lombok-*.jar 2>/dev/null | grep -v sources'], { timeoutMs: 10000 })
    .catch(() => null)
  // The hook environment may lack HOME, so the shell says where it is.
  const [home = '', launcher = '', ...jars] = (found?.stdout ?? '').split('\n').map(l => l.trim())
  if (!launcher.endsWith('jdtls') || !home.startsWith('/')) return null
  // The newest version, compared number by number (BSD sort on older macOS has no -V).
  const version = (jar: string) => (/lombok-([\d.]+)[^/]*\.jar$/.exec(jar)?.[1] ?? '0').split('.').map(Number)
  const newer = (a: string, b: string) => {
    const [x, y] = [version(a), version(b)]
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
    return false
  }
  const lombok = jars.filter(j => j.endsWith('.jar')).reduce((best, j) => (!best || newer(j, best) ? j : best), '')
  // One index per checkout: the folder's name plus a hash of the whole path, so similar paths never share one.
  const base = repo.slice(repo.lastIndexOf('/') + 1).replace(/[^\w.-]+/g, '_')
  return [launcher, lombok, `${home}/Library/Caches/change-review/jdtls/${base}-${shortHash(repo)}`]
}

/** A short stable name for a checkout (socket paths are limited to about 100 characters). */
const shortHash = (text: string) => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16).padStart(8, '0')
}

async function ping($: Engine, socket: string) {
  const res = await $.http.fetch('http://helper/', { method: 'POST', body: '{"op":"ping"}', socketPath: socket }).catch(() => null)
  return !!res?.ok
}

function start($: Engine, repo: string, kind: Kind): Service {
  let ready: (ok: boolean) => void = () => undefined
  const service: Service = { socket: '', ready: new Promise<boolean>(r => (ready = r)) }
  void (async () => {
    const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
    const root = env.CLAUDE_PLUGIN_ROOT ?? ''
    const extra = kind === 'ts' ? [await typescriptHome($, repo)] : await javaArgs($, repo)
    const tmp = await $.process.run(['mktemp', '-u', '-t', `cr-${kind}`], { timeoutMs: 10000 }).catch(() => null)
    if (!extra || !extra[0] || !root || tmp?.exitCode !== 0) return ready(false)
    // One jdtls per checkout for every session: its index folder is locked, and two would double the load.
    // Its socket has a fixed name, so a session finding one already answering uses it instead of starting another.
    const temp = tmp.stdout.trim()
    service.socket = kind === 'java' ? `${temp.slice(0, temp.lastIndexOf('/'))}/cr-java-${shortHash(repo)}.sock` : `${temp}.sock`
    if (kind === 'java' && (await ping($, service.socket))) return ready(true)
    let timer: { cancel?: () => void } | undefined
    try {
      timer = $.clock.after(30000, () => ready(false)) as unknown as { cancel?: () => void }
    } catch {
      // No clock here: the helper's own READY or exit still settles it.
    }
    try {
      const script = kind === 'ts' ? 'tsnav.cjs' : 'jdtnav.cjs'
      for await (const piece of $.process.spawn({ argv: ['node', `${root}/hooks/${script}`, service.socket, repo, ...extra], cwd: repo })) {
        if ('text' in piece && piece.text.includes('READY')) {
          timer?.cancel?.()
          ready(true)
        }
        if ('text' in piece && piece.text.includes('NO_TYPESCRIPT')) ready(false)
        if ('text' in piece && piece.text.includes('SHARED')) {
          // Another session's helper holds this checkout and may still be starting: wait for its socket.
          let isUp = await ping($, service.socket)
          for (let i = 0; i < 20 && !isUp; i++) {
            await $.clock.sleep(500).catch(() => undefined)
            isUp = await ping($, service.socket)
          }
          ready(isUp)
        }
      }
    } catch {
      // node missing or the helper failed: the heuristics answer instead.
    }
    ready(false)
    services.delete(`${kind}:${repo}`)
  })()
  return service
}

function serviceFor($: Engine, repo: string, kind: Kind) {
  const key = `${kind}:${repo}`
  const service = services.get(key) ?? start($, repo, kind)
  services.set(key, service)
  return service
}

/** Starts indexing a checkout's Java ahead of the first question: a review calls it for repos whose changes hold Java. */
export function warmJava($: Engine, repo: string) {
  serviceFor($, repo, 'java')
}

/** Asks the file's helper; null when there is none for its language, it is still indexing, or it does not answer in time. */
export async function askTs<T>($: Engine, repo: string, query: { op: string; file: string; line?: number; cols?: number[] }): Promise<T | null> {
  const kind = kindOf(query.file)
  if (!kind) return null
  const service = serviceFor($, repo, kind)
  if (!(await service.ready)) return null
  const res = await $.http
    .fetch('http://helper/', { method: 'POST', body: JSON.stringify(query), socketPath: service.socket })
    .catch(() => null)
  if (!res?.ok) {
    // Gone (another session's shared helper ended with it): the next question starts or finds one afresh.
    if (services.get(`${kind}:${repo}`) === service) services.delete(`${kind}:${repo}`)
    return null
  }
  try {
    const out = JSON.parse(res.text) as T & { error?: string; indexing?: boolean }
    return out.error || out.indexing ? null : out
  } catch {
    return null
  }
}

/** Definitions (or type definitions, or references) for several columns of one line, one list per column. */
export async function tsPlaces($: Engine, repo: string, op: 'def' | 'type' | 'refs', file: string, line: number, cols: number[]): Promise<TsPlace[][] | null> {
  const out = await askTs<{ results: TsPlace[][] }>($, repo, { op, file, line, cols })
  return out?.results ?? null
}

/** The compiler's colour class of every token, by line: [col, length, kind] runs. */
export async function tsColors($: Engine, repo: string, file: string): Promise<Record<string, [number, number, string][]> | null> {
  const out = await askTs<{ lines: Record<string, [number, number, string][]> }>($, repo, { op: 'classify', file })
  return out?.lines ?? null
}
