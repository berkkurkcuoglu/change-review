// Pure helpers: git output parsing, diff rows, the review prompt.
// Status parsing adapted from nvsravank/multirepo-diff-mod (MIT).

import type { FileChange, ReviewComment, Side } from '../types'

/** `no` is the line's number on its own side; a context line also carries its old number. */
export type Cell = { type: 'context' | 'add' | 'del'; no: number; text: string; oldNo?: number }

export type Row =
  | { kind: 'hunk'; text: string }
  | { kind: 'line'; cell: Cell; side: Side }

export type SplitRow =
  | { kind: 'hunk'; text: string }
  | { kind: 'pair'; left?: Cell; right?: Cell }

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/

/** `git status --porcelain=v1 -z -uall`. */
export function parseStatus(out: string): FileChange[] {
  const parts = out.split('\0')
  const files: FileChange[] = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? ''
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const path = entry.slice(3)
    if (xy === '??') {
      files.push({ path, status: '?' })
      continue
    }
    if (xy.includes('R') || xy.includes('C')) {
      files.push({ path, from: parts[++i] ?? '', status: 'R' })
      continue
    }
    const letter = xy.includes('D') ? 'D' : xy.includes('A') ? 'A' : 'M'
    files.push({ path, status: letter })
  }
  return files
}

/** `git diff --name-status -z -M`. */
export function parseNameStatus(out: string): FileChange[] {
  const parts = out.split('\0').filter(p => p !== '')
  const files: FileChange[] = []
  for (let i = 0; i < parts.length; i++) {
    const letter = (parts[i] ?? '')[0] ?? '?'
    if (letter === 'R' || letter === 'C') {
      files.push({ from: parts[i + 1] ?? '', path: parts[i + 2] ?? '', status: 'R' })
      i += 2
    } else {
      files.push({ path: parts[i + 1] ?? '', status: letter })
      i += 1
    }
  }
  return files
}

/** Splits `git diff` output into hunks, each starting at its `@@` line. */
export function toHunks(out: string): string[] {
  const hunks: string[] = []
  let current: string[] | null = null
  for (const line of out.split('\n')) {
    if (line.startsWith('@@')) {
      if (current) hunks.push(current.join('\n'))
      current = [line]
    } else if (current && line !== '' && !line.startsWith('\\')) {
      current.push(line)
    } else if (current && line === '') {
      current.push(' ')
    }
  }
  if (current) hunks.push(current.join('\n').replace(/\n $/, ''))
  return hunks
}

export function toRows(hunks: readonly string[]): Row[] {
  const rows: Row[] = []
  for (const hunk of hunks) {
    const lines = hunk.split('\n')
    const header = HUNK_HEADER.exec(lines[0] ?? '')
    let oldNo = header ? Number(header[1]) : 0
    let newNo = header ? Number(header[2]) : 0
    rows.push({ kind: 'hunk', text: header?.[3]?.trim() ?? '' })
    for (const line of lines.slice(1)) {
      const mark = line[0]
      const text = line.slice(1)
      if (mark === '-') rows.push({ kind: 'line', side: 'old', cell: { type: 'del', no: oldNo++, text } })
      else if (mark === '+') rows.push({ kind: 'line', side: 'new', cell: { type: 'add', no: newNo++, text } })
      else {
        rows.push({ kind: 'line', side: 'new', cell: { type: 'context', no: newNo, oldNo, text } })
        oldNo++
        newNo++
      }
    }
  }
  return rows
}

/** IntelliJ-style rows: removed lines on the left beside the added lines that replaced them. */
export function toSplit(rows: readonly Row[]): SplitRow[] {
  const out: SplitRow[] = []
  let dels: Cell[] = []
  let adds: Cell[] = []
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push({ kind: 'pair', left: dels[i], right: adds[i] })
    dels = []
    adds = []
  }
  for (const row of rows) {
    if (row.kind === 'hunk') {
      flush()
      out.push(row)
    } else if (row.cell.type === 'del') {
      if (adds.length) flush()
      dels.push(row.cell)
    } else if (row.cell.type === 'add') {
      adds.push(row.cell)
    } else {
      flush()
      out.push({ kind: 'pair', left: { ...row.cell, no: row.cell.oldNo ?? row.cell.no }, right: row.cell })
    }
  }
  flush()
  return out
}

export function formatReview(comments: readonly ReviewComment[], repoName: (path: string) => string): string {
  const repos = new Set(comments.map(c => c.repo))
  const sorted = [...comments].sort((a, b) => a.repo.localeCompare(b.repo) || a.file.localeCompare(b.file) || a.line - b.line)
  const items = sorted.map((c, i) => {
    const file = repos.size > 1 ? `${repoName(c.repo)}/${c.file}` : c.file
    const where = `${file}:${c.line}${c.side === 'old' ? ' (removed line)' : ''}`
    const code = c.code.trim() ? `\n   \`${c.code.trim().slice(0, 200)}\`` : ''
    return `${i + 1}. ${where}${code}\n   ${c.text.trim()}`
  })
  const scope = repos.size === 1 ? ` in ${repoName([...repos][0] ?? '')}` : ''
  return [`Review comments on the changes${scope}. Address each one:`, '', ...items].join('\n')
}

export type TreeRow =
  | { kind: 'dir'; path: string; name: string; depth: number; isCollapsed: boolean }
  | { kind: 'file'; change: FileChange; name: string; depth: number }

type Node = { dirs: Map<string, Node>; files: FileChange[] }

/**
 * Changed files as a folder tree: folders first, then files, each sorted by name.
 * A folder whose only child is one folder is merged with it (`src/main/java`), as IntelliJ does.
 * `collapsed` holds folder paths whose contents are hidden.
 */
export function toTree(files: readonly FileChange[], collapsed: ReadonlySet<string>): TreeRow[] {
  const root: Node = { dirs: new Map(), files: [] }
  for (const change of files) {
    const parts = change.path.split('/')
    let node = root
    for (const part of parts.slice(0, -1)) {
      let child = node.dirs.get(part)
      if (!child) {
        child = { dirs: new Map(), files: [] }
        node.dirs.set(part, child)
      }
      node = child
    }
    node.files.push(change)
  }

  const rows: TreeRow[] = []
  const walk = (node: Node, prefix: string, depth: number) => {
    for (const [first, start] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      let name = first
      let child = start
      while (child.files.length === 0 && child.dirs.size === 1) {
        const [[next, inner]] = [...child.dirs] as [[string, Node]]
        name = `${name}/${next}`
        child = inner
      }
      const path = prefix ? `${prefix}/${name}` : name
      const isCollapsed = collapsed.has(path)
      rows.push({ kind: 'dir', path, name, depth, isCollapsed })
      if (!isCollapsed) walk(child, path, depth + 1)
    }
    for (const change of [...node.files].sort((a, b) => a.path.localeCompare(b.path))) {
      rows.push({ kind: 'file', change, name: change.path.slice(change.path.lastIndexOf('/') + 1), depth })
    }
  }
  walk(root, '', 0)
  return rows
}

/** A line cut to `max` characters, tabs as two spaces, an ellipsis where it was cut. */
export function clip(text: string, max: number) {
  const plain = text.replace(/\t/g, '  ')
  return plain.length > max ? `${plain.slice(0, Math.max(1, max - 1))}…` : plain
}


/**
 * Which items show in a window `budget` rows tall, starting at item `top`.
 * `maxTop` is the furthest start that still fills the window, so the last items sit at its bottom.
 */
export function fitWindow(heights: readonly number[], top: number, budget: number) {
  let maxTop = 0
  let sum = 0
  for (let i = heights.length - 1; i >= 0; i--) {
    if (sum + (heights[i] ?? 0) > budget) {
      maxTop = Math.min(i + 1, heights.length - 1)
      break
    }
    sum += heights[i] ?? 0
  }
  const start = Math.max(0, Math.min(top, maxTop))
  let used = 0
  let end = start
  while (end < heights.length && used + (heights[end] ?? 0) <= budget) used += heights[end++] ?? 0
  return { start, end: Math.max(end, Math.min(start + 1, heights.length)), maxTop }
}

/** The index of the first added or removed line, unified or side by side; -1 when none. */
export function firstChangeIndex(rows: readonly (Row | SplitRow)[]) {
  return rows.findIndex(r =>
    r.kind === 'line' ? r.cell.type !== 'context' : r.kind === 'pair' ? r.left?.type === 'del' || r.right?.type === 'add' : false,
  )
}

const KEYWORDS = new Set(
  ('if else for while do switch case default break continue return throw try catch finally new delete typeof instanceof void in of ' +
    'var let const function class interface enum extends implements import export from as async await yield this super null true false ' +
    'public private protected static final abstract override readonly def fun func val fn pub mut impl struct trait type package ' +
    'int long short byte char boolean float double string number any unknown never undefined self None True False and or not is with lambda pass elif')
    .split(' '),
)

/** The names in a line worth looking up: calls, then capitalised types, then variables, each once; `col` is 1-based. */
export function symbolsIn(text: string, max = 10): { name: string; col: number }[] {
  const found = new Map<string, { name: string; col: number; rank: number }>()
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const name = m[0]
    if (name.length < 2 || KEYWORDS.has(name) || found.has(name)) continue
    const after = text.slice(m.index + name.length)
    const before = text.slice(0, m.index)
    // Text inside a string or comment is skipped when an odd number of quotes or a // comes before it.
    if ((before.match(/["'`]/g)?.length ?? 0) % 2 === 1 || before.includes('//') || /^\s*#/.test(before)) continue
    const rank = /^\s*\(/.test(after) ? 0 : /^[A-Z]/.test(name) ? 1 : 2
    found.set(name, { name, col: m.index + 1, rank })
  }
  return [...found.values()].sort((a, b) => a.rank - b.rank || a.col - b.col).slice(0, max).map(({ name, col }) => ({ name, col }))
}

/** `git grep -E` patterns for where `name` is defined, strictest first. */
export function definitionPatterns(raw: string): string[] {
  const name = raw.replace(/\$/g, '\\$')
  return [
    `\\b(def|fun|func|function|class|interface|enum|struct|trait|type|record|object|fn|module)[[:space:]]+${name}\\b`,
    `^[[:space:]]*(export[[:space:]]+)?(const|let|var|val)[[:space:]]+${name}[[:space:]]*[=:]`,
    `^[[:space:]]*([[:alnum:]_<>,?.]+[[:space:]]+)+${name}[[:space:]]*\\([^;]*$`,
  ]
}

/**
 * The line (1-based) where `name` is declared in a file's text: the nearest declaration at or above `line`,
 * else the first below it (a field declared later in a class). 0 when none.
 */
export function localDeclaration(text: string, name: string, line: number): number {
  const n = name.replace(/\$/g, '\\$')
  const forms = [
    `\\b(const|let|var|val|final|def|fn|mut|auto|readonly|private|protected|public|static)\\s+([\\w<>\\[\\],.?]+\\s+)*${n}\\b`,
    `\\b(?!(?:return|new|throw|await|yield|case|else|in|of|is|as|not|and|or)\\b)[A-Za-z_][\\w<>\\[\\],.?]*\\s+${n}\\s*(=(?!=)|;|,|\\)|:(?!:))`,
    `[(,]\\s*${n}\\s*(:(?!:)|=(?!=))`,
    `\\b(def|fun|func|function|fn|lambda)\\b.*[(,]\\s*${n}\\s*[,)]`,
    `[(,]\\s*${n}\\s*[,)].*=>`,
    `\\bfor\\s+\\(?\\s*(\\w+\\s+)?${n}\\s+(in|of|:)`,
    `\\b(def|fun|func|function|class|interface|enum|struct|trait|type|record|object|fn)\\s+${n}\\b`,
  ].map(f => new RegExp(f))
  // A bare `name = …` (Python, Ruby) is only taken when nothing declares it, and then its first one.
  const assign = new RegExp(`^\\s*${n}\\s*(:[^=]*)?=(?!=)`)
  const lines = text.split('\n').map(l => l.replace(/\/\/.*$|#.*$/, ''))
  const isDecl = (l: string) => forms.some(f => f.test(l))
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) if (isDecl(lines[i] ?? '')) return i + 1
  for (let i = line; i < lines.length; i++) if (isDecl(lines[i] ?? '')) return i + 1
  return lines.findIndex(l => assign.test(l)) + 1
}

/** The first `path:line` in a tool's text answer. */
export function parseLocation(text: string): { path: string; line: number } | null {
  const m = /((?:[A-Za-z]:)?[^\s:()'"]*[^\s:()'"/]\.[A-Za-z0-9]+):(\d+)/.exec(text)
  return m ? { path: m[1] ?? '', line: Number(m[2]) } : null
}

/** A whole file as one hunk of unchanged lines, to show a file that has no changes. */
export function asContext(text: string): string[] {
  const lines = text.replace(/\n$/, '').split('\n')
  return [[`@@ -1,${lines.length} +1,${lines.length} @@`, ...lines.map(l => ` ${l}`)].join('\n')]
}


/** The lines a diff shows, on each side: the only lines GitHub takes review comments on. */
export function diffLines(hunks: readonly string[]): { old: Set<number>; new: Set<number> } {
  const old = new Set<number>()
  const fresh = new Set<number>()
  for (const row of toRows(hunks)) {
    if (row.kind !== 'line') continue
    if (row.cell.type === 'del') old.add(row.cell.no)
    else fresh.add(row.cell.no)
    if (row.cell.type === 'context' && row.cell.oldNo !== undefined) old.add(row.cell.oldNo)
  }
  return { old, new: fresh }
}

/** True when a path climbs out of where it is joined (a `..` segment). */
export const climbsOut = (path: string) => /(^|[\\/])\.\.([\\/]|$)/.test(path)

/**
 * Runs `fn` on each item, one at a time for items of the same GitHub repo and in parallel across repos:
 * PRs of one repo share a clone, whose fetch and worktree add take git's locks. Results keep the items' order.
 */
export async function perRepoInTurn<T extends { owner?: string; repo?: string; pr?: { owner: string; repo: string } }, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const keyOf = (item: T) => (item.pr ? `${item.pr.owner}/${item.pr.repo}` : `${item.owner ?? ''}/${item.repo ?? ''}`)
  const out: R[] = new Array(items.length)
  const groups = new Map<string, number[]>()
  items.forEach((item, i) => groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), i]))
  await Promise.all(
    [...groups.values()].map(async indexes => {
      for (const i of indexes) out[i] = await fn(items[i] as T)
    }),
  )
  return out
}
