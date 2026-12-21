// Drives a real VS Code window to check what the in-process tests cannot reach:
// the right-click menu, keyboard shortcuts, images, dialogs, saving and Copilot Chat. Run with `pnpm test:ui`.
// Set LIVE_DOCS_VSIX to a packaged .vsix to check the installed extension instead of the working tree.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath } from '@vscode/test-electron'
import { chromium } from 'playwright-core'

const root = resolve(import.meta.dirname, '..')
const port = 9339
const plan = `# Release plan

Ship the new API by March.

![Logo](assets/logo.png)

- [ ] Review with the team
- [ ] Ship it

## Notes

${Array.from({ length: 40 }, (_, index) => `Note ${index + 1} is a line of filler that makes the document scroll.`).join('\n\n')}
`

const executable = process.env.VSCODE_PATH ?? (await downloadAndUnzipVSCode())
const scratch = await mkdtemp(join(tmpdir(), 'live-docs-ui-'))
const workspace = join(scratch, 'workspace')
const userData = join(scratch, 'user-data')
const file = join(workspace, 'plan.md')
await mkdir(join(userData, 'User'), { recursive: true })
await mkdir(workspace, { recursive: true })
await writeFile(file, plan)
await mkdir(join(workspace, 'assets'))
await writeFile(
  join(workspace, 'assets', 'logo.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'),
)
await writeFile(
  join(userData, 'User', 'settings.json'),
  JSON.stringify({
    'workbench.editorAssociations': { '*.md': 'liveDocs.editor' },
    // Draw menus in the page so they can be inspected.
    'window.menuStyle': 'custom',
    // Use VS Code's own file dialog, which can be driven, instead of the system one.
    'files.simpleDialog.enable': true,
    'workbench.startupEditor': 'none',
    'security.workspace.trust.enabled': false,
  }),
)

const extensions = join(scratch, 'extensions')
const vsix = process.env.LIVE_DOCS_VSIX
if (vsix) {
  const [cli] = resolveCliArgsFromVSCodeExecutablePath(executable)
  const install = spawnSync(
    cli,
    [`--extensions-dir=${extensions}`, `--user-data-dir=${userData}`, '--install-extension', resolve(vsix)],
    { encoding: 'utf8' },
  )
  assert.equal(install.status, 0, `installing ${vsix} failed:\n${install.stdout}${install.stderr}`)
}

const app = spawn(
  executable,
  [
    workspace,
    file,
    ...(vsix ? [] : [`--extensionDevelopmentPath=${root}`, '--disable-extensions']),
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    `--remote-debugging-port=${port}`,
    '--skip-welcome',
    '--skip-release-notes',
  ],
  { stdio: 'ignore' },
)

async function retry(what, action, timeout = 30_000) {
  const deadline = Date.now() + timeout
  let failure
  for (;;) {
    try {
      const value = await action()
      if (value) {
        return value
      }
    } catch (error) {
      // Not ready yet.
      failure = error
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`, { cause: failure })
    }
    await new Promise((done) => setTimeout(done, 250))
  }
}

let browser
let window
try {
  browser = await retry('VS Code to start', () => chromium.connectOverCDP(`http://127.0.0.1:${port}`))
  const page = await retry('the workbench window', () =>
    browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().includes('workbench')),
  )
  window = page
  const frame = await retry('the Live Docs editor', async () => {
    for (const candidate of page.frames()) {
      if ((await candidate.locator('.ld-prose').count()) > 0) {
        return candidate
      }
    }
    return null
  })
  const menu = page.locator('.context-view .monaco-menu .action-label').filter({ visible: true })
  const menuItems = async () => {
    await menu.first().waitFor({ timeout: 5000 })
    return menu.allTextContents()
  }
  if (process.env.LIVE_DOCS_DEBUG) {
    console.log(
      await frame.evaluate(() => {
        const style = getComputedStyle(document.body)
        const read = (name) => style.getPropertyValue(name).trim()
        return {
          classes: document.body.className,
          editorForeground: read('--vscode-editor-foreground'),
          foreground: read('--vscode-foreground'),
          editorBackground: read('--vscode-editor-background'),
          bodyColor: style.color,
        }
      }),
    )
  }
  const paragraph = frame.locator('.ld-prose > p', { hasText: 'Ship the new API' })
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

  const image = frame.locator('.ld-prose img[data-src]')
  await retry('the image to load', () => image.evaluate((element) => element.complete && element.naturalWidth === 1))
  assert.equal(await image.getAttribute('data-src'), 'assets/logo.png')
  console.log('  ✓ an image with a relative path is shown')

  // Find in the document.
  await paragraph.click()
  await page.keyboard.press(`${mod}+f`)
  const findBox = page.locator('.simple-find-part.visible')
  await findBox.waitFor({ timeout: 5000 }).catch(() => {})
  assert.equal(await findBox.count(), 1, `${mod}+F opens the find box`)
  await page.keyboard.type('Note 33 is')
  await page.keyboard.press('Enter')
  const found = frame.locator('.ld-prose > p', { hasText: 'Note 33 is' })
  await retry('the match to be scrolled into view', () =>
    found.evaluate((element) => {
      const box = element.getBoundingClientRect()
      return box.top >= 0 && box.bottom <= window.innerHeight
    }),
  )
  // Closing the find box hands the match back to the editor as its selection.
  await page.keyboard.press('Escape')
  await findBox.waitFor({ state: 'detached', timeout: 5000 })
  assert.deepEqual(
    await frame.evaluate(() => ({ selection: String(window.getSelection()), inEditor: document.activeElement?.classList.contains('ld-prose') })),
    { selection: 'Note 33 is', inEditor: true },
  )
  console.log(`  ✓ ${mod}+F finds text, scrolls to it, and leaves it selected when closed`)
  await page.keyboard.press(`${mod}+Home`)

  // Right-click without a selection: no comment entry.
  await paragraph.click()
  await paragraph.click({ button: 'right' })
  const plainMenu = await menuItems()
  assert.ok(!plainMenu.includes('Add Comment'), `no "Add Comment" without a selection: ${plainMenu.join(', ')}`)
  await page.keyboard.press('Escape')
  console.log('  ✓ the context menu has no comment entry without a selection')

  // Kept so that a failure of the focus check below says what took the focus away.
  await frame.evaluate(() => {
    window.focusEvents = []
    for (const type of ['focusin', 'focusout', 'mousedown', 'message']) {
      window.addEventListener(
        type,
        (event) => {
          const what = type === 'message' ? JSON.stringify(event.data).slice(0, 60) : `${event.target.tagName}.${event.target.className}`
          window.focusEvents.push(`${Math.round(performance.now())} ${type} ${what} windowFocused=${document.hasFocus()}`)
        },
        true,
      )
    }
  })
  // Right-click on a selection: Add Comment opens the composer.
  await paragraph.click({ clickCount: 3 })
  await paragraph.click({ button: 'right' })
  const selectionMenu = await menuItems()
  assert.ok(selectionMenu.includes('Add Comment'), `"Add Comment" on a selection: ${selectionMenu.join(', ')}`)
  // The menu ignores a click that follows its opening too closely, as a person's never would.
  await page.waitForTimeout(500)
  await menu.filter({ hasText: 'Add Comment' }).click()
  const composer = frame.locator('.ld-card textarea')
  await composer.waitFor({ timeout: 5000 })
  const focused = await frame.evaluate(() => ({ tag: document.activeElement?.tagName, events: window.focusEvents }))
  assert.equal(focused.tag, 'TEXTAREA', `the comment box has the focus. Events before this:\n${focused.events.join('\n')}`)
  console.log('  ✓ right-click > Add Comment opens a focused comment box for the selection')

  await page.keyboard.type('Is March realistic?')
  await frame.getByRole('button', { name: 'Add as a comment without asking Copilot' }).click()
  // By default comments go to VS Code's storage for the workspace, not into the workspace.
  const threads = await retry('the thread file', async () => {
    const storage = join(userData, 'User', 'workspaceStorage')
    for (const entry of await readdir(storage)) {
      const folder = join(storage, entry, 'live-docs.copilot-live-docs', 'threads')
      for (const name of await readdir(folder).catch(() => [])) {
        if (name.startsWith('plan.md-')) {
          return JSON.parse(await readFile(join(folder, name), 'utf8')).threads
        }
      }
    }
    return null
  })
  assert.deepEqual((await readdir(workspace)).sort(), ['assets', 'plan.md'], 'nothing is added to the workspace')
  assert.equal(threads[0].anchor.exact, 'Ship the new API by March.')
  assert.equal(threads[0].comments[0].body, 'Is March realistic?')
  assert.equal(await frame.locator('.ld-thread').first().textContent(), 'Ship the new API by March.')
  console.log('  ✓ the comment is saved outside the workspace and its passage is highlighted')

  // The keyboard shortcut, and a comment box that is abandoned by going to another thread.
  const heading = frame.locator('.ld-prose h1')
  const draft = frame.locator('.ld-card[data-thread-id="__draft"] textarea')
  await heading.click({ clickCount: 3 })
  await page.keyboard.press(`${mod}+Alt+m`)
  await draft.waitFor({ timeout: 5000 })
  await page.keyboard.type('abandoned')
  assert.equal(await draft.inputValue(), 'abandoned')
  await frame.locator('.ld-card:not([data-thread-id="__draft"])').click()
  await draft.waitFor({ state: 'detached', timeout: 5000 })
  await heading.click({ clickCount: 3 })
  await page.keyboard.press(`${mod}+Alt+m`)
  await draft.waitFor({ timeout: 5000 })
  assert.equal(await draft.inputValue(), '', 'a new comment box starts empty')
  await page.keyboard.press('Escape')
  await draft.waitFor({ state: 'detached', timeout: 5000 })
  console.log('  ✓ the shortcut opens a comment box, and an abandoned one leaves no text behind')

  // Starting a comment far down the document must not move or rewrap what is being read.
  const note = frame.locator('.ld-prose > p', { hasText: 'Note 20 is' })
  await note.scrollIntoViewIfNeeded()
  await note.click({ clickCount: 3 })
  const place = () =>
    note.evaluate((element) => {
      const box = element.getBoundingClientRect()
      const input = document.querySelector('.ld-card[data-thread-id="__draft"] textarea')?.getBoundingClientRect()
      return {
        top: Math.round(box.top),
        width: Math.round(box.width),
        inputInView: input ? input.top >= 0 && input.bottom <= window.innerHeight : null,
      }
    })
  const before = await place()
  await page.keyboard.press(`${mod}+Alt+m`)
  await draft.waitFor({ timeout: 5000 })
  await page.waitForTimeout(500)
  const after = await place()
  assert.deepEqual(
    { top: after.top, width: after.width, inputInView: after.inputInView },
    { top: before.top, width: before.width, inputInView: true },
    'the passage stays where it was and the comment box is in view',
  )
  assert.equal(await frame.evaluate(() => document.activeElement?.tagName), 'TEXTAREA')
  console.log('  ✓ starting a comment keeps the passage in place, with the comment box in view')

  // The model button asks the extension for its model picker.
  await frame.locator('.ld-card[data-thread-id="__draft"] .ld-model-button').click()
  const picker = page.locator('.quick-input-widget', { hasText: 'Model for Copilot replies in Live Docs' })
  const noModels = page.locator('.notification-toast', { hasText: 'Live Docs found no language models' })
  await picker.or(noModels).first().waitFor({ timeout: 10_000 })
  const offered = (await picker.count()) > 0 && (await picker.isVisible())
  if (offered) {
    await page.keyboard.press('Escape')
  }
  console.log(`  ✓ the model button ${offered ? 'opens the model picker' : 'reports that no models are available (none in this test window)'}`)
  await heading.scrollIntoViewIfNeeded()
  await frame.locator('.ld-card[data-thread-id="__draft"] textarea').focus()
  await page.keyboard.press('Escape')
  await draft.waitFor({ state: 'detached', timeout: 5000 })

  // Typing, keyboard undo, and save.
  await heading.click()
  await page.keyboard.press('End')
  await page.keyboard.type(' 2027')
  await retry('the typed text', async () => (await heading.textContent()) === 'Release plan 2027')
  await new Promise((done) => setTimeout(done, 500))
  for (let presses = 0; presses < 5 && (await heading.textContent()) !== 'Release plan'; presses += 1) {
    await page.keyboard.press(`${mod}+z`)
    await new Promise((done) => setTimeout(done, 400))
  }
  assert.equal(await heading.textContent(), 'Release plan')
  console.log('  ✓ keyboard undo reverts typing through the document')

  await frame.getByRole('checkbox').first().click()
  await page.keyboard.press(`${mod}+s`)
  const saved = await retry('the file to be saved', async () => {
    const content = await readFile(file, 'utf8')
    return content === plan ? null : content
  })
  assert.equal(saved, plan.replace('- [ ] Review', '- [x] Review'))
  console.log('  ✓ ticking a task and saving changes one character on disk')

  // Continue in Chat, against VS Code's real chat view.
  await heading.scrollIntoViewIfNeeded()
  const marker = frame.getByRole('button', { name: 'Show this comment thread' })
  if ((await marker.count()) > 0) {
    await marker.first().click()
  }
  await frame.locator('.ld-card-active .ld-chat-button').click()
  const chatInput = page.locator('.interactive-input-part .monaco-editor .view-lines').first()
  await retry('the chat input to hold the hand-off', async () =>
    (await chatInput.textContent()).replace(/\u00a0/g, ' ').includes('Pick up this comment on `plan.md` (attached).'),
  )
  const chat = (await page.locator('.interactive-input-part').first().innerText()).replace(/\u00a0/g, ' ')
  assert.ok(chat.includes('Is March realistic?'), `the chat input has the comment:\n${chat}`)
  assert.equal(
    await page.locator('.interactive-input-part .chat-attached-context-attachment', { hasText: 'plan.md' }).count(),
    1,
    'the document is attached to the chat',
  )
  // `interactive-request` is the class VS Code puts on a message once it has been sent.
  assert.equal(await page.locator('.interactive-request').count(), 0, 'nothing has been sent')
  console.log('  ✓ Continue in Chat opens a new Copilot Chat with the thread typed in, the document attached, unsent')

  const created = join(workspace, 'notes.md')
  const quickInput = page.locator('.quick-input-widget input.input').filter({ visible: true })
  await page.keyboard.press('F1')
  await quickInput.fill('>Live Docs: New Document')
  await page.locator('.quick-input-list .monaco-list-row', { hasText: 'Live Docs: New Document' }).first().waitFor()
  await page.keyboard.press('Enter')
  await retry('the save dialog', async () => (await quickInput.inputValue()).endsWith('plan.md'))
  await quickInput.fill(created)
  await page.waitForTimeout(500)
  await page.keyboard.press('Enter')
  assert.equal(await retry('the new file', () => readFile(created, 'utf8')), '# Untitled\n\n')
  await retry('the new document to open in Live Docs', async () => {
    for (const candidate of page.frames()) {
      const title = candidate.locator('.ld-prose h1')
      if ((await title.count()) === 1 && (await title.textContent()) === 'Untitled') {
        return true
      }
    }
    return false
  })
  console.log('  ✓ New Document creates a file and opens it in Live Docs')

} finally {
  if (process.env.LIVE_DOCS_SCREENSHOT) {
    await window?.screenshot({ path: process.env.LIVE_DOCS_SCREENSHOT }).catch(() => {})
  }
  await browser?.close().catch(() => {})
  // VS Code keeps writing to its data folder until it has exited.
  if (app.exitCode === null) {
    const exited = new Promise((done) => app.once('exit', done))
    app.kill()
    const forced = setTimeout(() => app.kill('SIGKILL'), 10_000)
    await exited
    clearTimeout(forced)
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
}
