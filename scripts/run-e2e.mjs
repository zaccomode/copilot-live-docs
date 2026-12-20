// Runs the tests in src/test inside a real VS Code instance: `pnpm test:e2e`.
// Set VSCODE_PATH to use an installed VS Code instead of downloading one.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runTests } from '@vscode/test-electron'

const root = resolve(import.meta.dirname, '..')
const workspace = await mkdtemp(join(tmpdir(), 'live-docs-e2e-'))

try {
  await runTests({
    ...(process.env.VSCODE_PATH ? { vscodeExecutablePath: process.env.VSCODE_PATH } : {}),
    extensionDevelopmentPath: root,
    extensionTestsPath: join(root, 'dist', 'test', 'suite.cjs'),
    extensionTestsEnv: { LIVE_DOCS_TEST: process.env.LIVE_DOCS_TEST ?? '' },
    launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
  })
} finally {
  await rm(workspace, { recursive: true, force: true })
}
