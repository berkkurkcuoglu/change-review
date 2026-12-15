// First-use setup: which stacks someone works with, what each needs on this machine, and how to ask Claude to install it.

import type { EngineInterface } from 'claude-code'

type Engine = EngineInterface

export type StackId = 'java' | 'ts' | 'kotlin' | 'python' | 'go' | 'terraform' | 'helm' | 'actions'
export type Tool = 'jdtls' | 'node'
export type Tools = Record<Tool, boolean>
/** What the store keeps between sessions: whether setup ran, the stacks picked, and the hints dismissed. */
export type SetupState = { done: boolean; stacks: StackId[]; dismissed: string[] }

export const STACKS: { id: StackId; label: string; tool?: Tool }[] = [
  { id: 'java', label: 'Java / Spring', tool: 'jdtls' },
  { id: 'ts', label: 'TypeScript / React', tool: 'node' },
  { id: 'kotlin', label: 'Kotlin' },
  { id: 'python', label: 'Python' },
  { id: 'go', label: 'Go' },
  { id: 'terraform', label: 'Terraform' },
  { id: 'helm', label: 'Helm / Kubernetes' },
  { id: 'actions', label: 'GitHub Actions' },
]

export const NO_SETUP: SetupState = { done: false, stacks: [], dismissed: [] }

/** The stacks a set of tracked files shows, for the boxes ticked at first. */
export function detectStacks(files: string[]): StackId[] {
  const has = (re: RegExp) => files.some(f => re.test(f))
  const found: StackId[] = []
  if (has(/(^|\/)(pom\.xml|build\.gradle(\.kts)?)$|\.java$/)) found.push('java')
  if (has(/(^|\/)(package\.json|tsconfig\.json)$/)) found.push('ts')
  if (has(/\.kts?$/)) found.push('kotlin')
  if (has(/\.py$|(^|\/)pyproject\.toml$/)) found.push('python')
  if (has(/(^|\/)go\.mod$/)) found.push('go')
  if (has(/\.tf$/)) found.push('terraform')
  if (has(/(^|\/)Chart\.ya?ml$/)) found.push('helm')
  if (has(/(^|\/)\.github\/workflows\//)) found.push('actions')
  return found
}

/** Which tools are on this machine, as the mod would find them. */
export async function checkTools($: Engine): Promise<Tools> {
  const out = await $.process
    .run(['sh', '-c', 'for p in "$(command -v jdtls)" /opt/homebrew/bin/jdtls /usr/local/bin/jdtls; do [ -x "$p" ] && echo jdtls && break; done; command -v node >/dev/null && echo node'], { timeoutMs: 10000 })
    .catch(() => null)
  const lines = (out?.stdout ?? '').split('\n').map(l => l.trim())
  return { jdtls: lines.includes('jdtls'), node: lines.includes('node') }
}

const INSTALL: Record<Tool, string> = {
  jdtls:
    'jdtls (the Eclipse Java language server; it needs Java 21 or newer): on macOS `brew install jdtls`, elsewhere the package manager or the releases at https://github.com/eclipse-jdtls/eclipse.jdt.ls. Afterwards `command -v jdtls` must print its path.',
  node: 'Node.js: on macOS `brew install node`, elsewhere the package manager or https://nodejs.org. Afterwards `command -v node` must print its path.',
}

/** The request Claude gets for the missing tools: what to install and how to check it, nothing else. */
export function installAsk(tools: Tool[]): string {
  return [
    'Install what the change-review mod needs for exact Go to and usages on this machine:',
    ...tools.map(t => `- ${INSTALL[t]}`),
    'Ask before each install, check each one worked, and install nothing else. A change-review session started after this uses it.',
  ].join('\n')
}
