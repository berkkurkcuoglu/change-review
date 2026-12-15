// First-use setup: which stacks someone works with, what each needs on this machine, and how to ask Claude to install it.

import type { EngineInterface } from 'claude-code'

import { which } from './host'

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
  const [jdtls, node] = await Promise.all([which($, 'jdtls').catch(() => ''), which($, 'node').catch(() => '')])
  return { jdtls: !!jdtls, node: !!node }
}

const INSTALL: Record<Tool, string> = {
  jdtls:
    'jdtls (the Eclipse Java language server; current releases need Java 25 or newer, which `JAVA_HOME` should point at when an older Java comes first on PATH): on macOS `brew install jdtls`; on Linux the package manager or Homebrew; on Windows, or where no package has it, the release archive from https://github.com/eclipse-jdtls/eclipse.jdt.ls unpacked with its `bin` folder added to PATH (Windows uses `bin\\jdtls.bat`, which needs Python 3.9 or newer). Afterwards `jdtls` must be found on PATH (`command -v jdtls`, or `where jdtls` on Windows).',
  node: 'Node.js: on macOS `brew install node`; on Linux the package manager; on Windows `winget install OpenJS.NodeJS.LTS`; or the installer from https://nodejs.org. Afterwards `node --version` must work in a new terminal.',
}

/** The request Claude gets for the missing tools: what to install and how to check it, nothing else. */
export function installAsk(tools: Tool[]): string {
  return [
    'Install what the change-review mod needs for exact Go to and usages on this machine:',
    ...tools.map(t => `- ${INSTALL[t]}`),
    'Ask before each install, check each one worked, and install nothing else. A change-review session started after this uses it.',
  ].join('\n')
}
