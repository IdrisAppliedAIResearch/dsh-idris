// Plugin of the laptop's DSH: where the agents' programs are, and a temporary folder that stays clean.
// Loaded by chat-agent.patch.yml straight from C:\agent-tools\plugin. It has no dependencies.
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'agent-tools'

const ROOT = 'C:\\agent-tools'
const TEMP = join(ROOT, 'tmp')

/** Every command the agent runs inherits this. The user's own PATH and settings stay as they are. */
function prepareEnvironment() {
  const env = process.env
  const own = ['bin', 'python', 'python\\Scripts', 'pwsh'].map(folder => join(ROOT, folder))
  env.PATH = [...own, ...(env.PATH ?? '').split(';').filter(entry => entry && !own.includes(entry))].join(';')
  env.PYTHONUTF8 = '1'                      // otherwise Python stops at the first character outside cp1252
  // Caches of its programs, which would otherwise appear in the home folder.
  env.MPLCONFIGDIR = join(ROOT, 'python', '.matplotlib')
  env.PIP_CACHE_DIR = join(TEMP, 'pip')
  env.UV_CACHE_DIR = join(TEMP, 'uv')
  env.UV_PYTHON_INSTALL_DIR = join(TEMP, 'uv-python')
  // A temporary folder outside the home folder: installers started from inside it run with Low
  // integrity and hang. Only while the harness is unconfined, because DSH's sandbox refuses to mark
  // the home folder as long as the temporary folder is inside it, and that refusal is worth keeping.
  if (env.DSH_PERMISSION_MODE !== 'danger-full-access') return
  mkdirSync(TEMP, { recursive: true })
  env.TEMP = env.TMP = TEMP
  emptyTemp()
  return emptyTemp
}

const CACHES = new Set(['pip', 'uv', 'uv-python', 'node-compile-cache'])

/** Only this harness uses the folder, so whatever a run left there goes when it ends, and at the latest when the next one starts. Caches may stay for two days. */
function emptyTemp() {
  const old = Date.now() - 2 * 24 * 3600 * 1000
  for (const entry of readdirSync(TEMP)) {
    const path = join(TEMP, entry)
    try { if (!CACHES.has(entry) || statSync(path).mtimeMs < old) rmSync(path, { recursive: true, force: true }) } catch { /* in use */ }
  }
}

export function apply(ctx) {
  const tidy = prepareEnvironment()
  if (tidy) ctx.effect(() => tidy)
}
