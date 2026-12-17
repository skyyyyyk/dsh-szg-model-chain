/**
 * Resolve the official `@deepseek-ai/*` packages for tests (Node ESM `resolve` hook).
 *
 * ## Why it exists
 *
 * The plugin imports `@deepseek-ai/dsh-llm` / `dsh-tools` / `schemastery`. In production the
 * DSH host resolves those packages through its own module map; a plain `node tests/...` run
 * does not, and fails with `ERR_MODULE_NOT_FOUND`.
 *
 * This hook only affects the test process. It maps bare specifiers to official packages found
 * in this order:
 *   1. `DSH_OFFICIAL_PACKAGES` — one or more directories that contain `@deepseek-ai/*`
 *      (separated by the platform delimiter), useful for an extracted host runtime.
 *   2. `DSH_INSTALL_DIR` — the DSH CLI package directory (`.../@deepseek-ai/dsh`); its parent
 *      is used.
 *   3. `<repo>/node_modules/@deepseek-ai` — a normal `pnpm install` with the peer devDependencies.
 *   4. `$DSH_HOME/dsh-runtimes/<runtime>/node_modules/@deepseek-ai` — where the desktop build
 *      keeps its runtimes.
 *
 * When a package is not found, the hook returns `nextResolve(...)`: it never swallows the real
 * resolution error and never guesses a path.
 *
 * @module dsh-szg-model-chain/tests/resolve-hooks
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Candidate directories containing the official `@deepseek-ai/*` packages.
 * @returns existing directories only.
 */
function officialRoots() {
  const roots = []
  const explicit = process.env.DSH_OFFICIAL_PACKAGES
  if (explicit !== undefined && explicit.length > 0) {
    for (const entry of explicit.split(delimiter)) {
      if (entry.length > 0) roots.push(resolvePath(entry))
    }
  }
  const install = process.env.DSH_INSTALL_DIR
  if (install !== undefined && install.length > 0) roots.push(resolvePath(install, '..'))

  roots.push(resolvePath(process.cwd(), 'node_modules', '@deepseek-ai'))

  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const runtimes = join(home, 'dsh-runtimes')
  if (existsSync(runtimes)) {
    for (const name of readdirSync(runtimes)) {
      roots.push(join(runtimes, name, 'node_modules', '@deepseek-ai'))
    }
  }
  return roots.filter((dir) => existsSync(dir))
}

const ROOTS = officialRoots()

/** Read a JSON file without throwing. */
function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

/** Whether a path is a regular file. */
function isFile(file) {
  try { return statSync(file).isFile() } catch { return false }
}

/**
 * Resolve one package subpath through its `exports` map.
 * @param pkg - parsed package.json.
 * @param subpath - '.' or './name'.
 * @returns relative entry path, or null.
 */
function exportEntry(pkg, subpath) {
  const exportsField = pkg?.exports
  if (typeof exportsField === 'string') return subpath === '.' ? exportsField : null
  if (exportsField === null || typeof exportsField !== 'object') return null
  const entry = exportsField[subpath]
  if (typeof entry === 'string') return entry
  if (entry !== null && typeof entry === 'object') return entry.import ?? entry.default ?? entry.require ?? null
  return null
}

/**
 * Map a bare specifier to an actual file of an installed official package.
 * @param specifier - the requested specifier.
 * @returns an absolute file path, or null when this hook should not handle it.
 */
function locate(specifier) {
  let name = ''
  let sub = ''
  if (specifier.startsWith('@deepseek-ai/')) {
    const rest = specifier.slice('@deepseek-ai/'.length)
    const slash = rest.indexOf('/')
    name = slash < 0 ? rest : rest.slice(0, slash)
    sub = slash < 0 ? '' : rest.slice(slash + 1)
  } else if (specifier === 'schemastery' || specifier === 'cosmokit') {
    name = specifier
  } else return null

  for (const root of ROOTS) {
    const pkgDir = join(root, name)
    const pkg = readJson(join(pkgDir, 'package.json'))
    if (pkg === null) continue
    const subpath = sub.length === 0 ? '.' : `./${sub}`
    const candidates = [
      exportEntry(pkg, subpath),
      sub.length === 0 ? pkg.module : null,
      sub.length === 0 ? pkg.main : null,
      sub.length === 0 ? null : `./lib/${sub}.js`,
      sub.length === 0 ? null : `./lib/${sub}/index.js`,
    ].filter((value) => typeof value === 'string' && value.length > 0)
    for (const rel of candidates) {
      const file = join(pkgDir, rel)
      if (isFile(file)) return file
    }
  }
  return null
}

/**
 * Node ESM resolve hook.
 * @param specifier - requested specifier.
 * @param context - resolve context (parentURL / conditions).
 * @param nextResolve - default resolution.
 * @returns resolve result.
 */
export async function resolve(specifier, context, nextResolve) {
  const file = locate(specifier)
  if (file !== null) return { url: pathToFileURL(file).href, shortCircuit: true }
  return nextResolve(specifier, context)
}
