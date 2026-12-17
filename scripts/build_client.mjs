/**
 * 多模型使用顺序 · 浏览器半边构建脚本（自包含，无需 DSH 的客户端工具链）。
 *
 * ## 为什么需要它
 *
 * 本插件的浏览器半边含 TSX 组件与 CSS，用 **esbuild** 现场打包成 `lib/client.js`；
 * 产物契约逐条对齐 DSH 官方客户端预设（`packages/client/tsdown.client.ts`）。
 *
 * ## 产物契约（dsh 0.2.0，逐条对齐官方 `packages/client/tsdown.client.ts`）
 *
 * 1. **工厂信封**：`window.__ModuleLoader__.load({ id, factory: (require) => {...} })`；
 *    factory 是同步 CJS 工厂，`module.exports` 就是包导出（`name / inject / apply`）。
 *    实现方式 = esbuild 出 CJS，再用 `banner`/`footer` 包住 —— **让 esbuild 自己
 *    知道前缀行数**，sourcemap 偏移因此天然正确（手工切片再回填会很脆弱）。
 * 2. **外部化**：只有平台种子表里的标识符保持 `require(...)`（`react` /
 *    `react/jsx-runtime` / `@deepseek-ai/dsh-client-ui-primitives`），其余全部内联。
 *    多外部化一个 = 运行期 `require missed the module table`；少一个 = 重复实例。
 * 3. **样式**：`.css` 由虚拟模块编译成「注入 `<style data-plugin-css=...>` 的代码」，
 *    随 factory 执行注入。**不能**让 esbuild 出独立 CSS 文件。
 * 4. **HMR**：产物自带 sourceMappingURL，宿主 `client-hmr` 按 mtime/size 轮询本文件，
 *    变了就让浏览器热替换（无需重启宿主）。★但 `dsh.client` **声明本身**被缓存到
 *    重启为止，所以「从无到有」这次必须重启宿主。
 *
 * ## 跑法
 *
 *   node scripts/build_client.mjs
 *
 * 构建后自检：本脚本会跑一遍「工厂可执行性」冒烟（假窗口 + 假 require 表），
 * 断言工厂能执行且导出 `name / inject / apply`，并核对关键类名确实进了样式。
 *
 * @module dsh-szg-model-chain/scripts/build_client
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 本包名（模块身份，写进 `__ModuleLoader__.load` 的 id 与样式标签的归属）。 */
const PLUGIN_ID = 'dsh-szg-model-chain'

/**
 * 平台种子表（dsh 0.2.0 `packages/client/web/src/platform.ts` 的 `PLATFORM_MODULES`）。
 *
 * ★这是**运行期契约**不是构建偏好：不在表里的标识符一旦被 `require`，浏览器侧
 * 会直接抛 `require("x") missed the module table`。改这份名单前先核对上游那一行。
 */
const PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')
const ENTRY = join(PACKAGE_ROOT, 'src', 'client', 'index.ts')
const OUT_FILE = join(PACKAGE_ROOT, 'lib', 'client.js')

/**
 * 冒烟必须命中的类名。
 *
 * 为什么不只断言「注入了非空样式」：样式编译链一旦漏了某个文件，症状是**静默少样式**
 * （页面照样渲染、只是难看），只有点名核对才抓得住。这里覆盖外壳、链编辑器行与表格。
 */
const REQUIRED_CSS_CLASSES = [
  'szgmc-root',
  'szgmc-card',
  'szgmc-row',
  'szgmc-select',
  'szgmc-table',
  'szgmc-btn',
]

/**
 * 找一个可用的 esbuild：优先本包 node_modules，其次 `ESBUILD_PATH` 指向的包目录。
 * @returns esbuild 模块。
 * @throws 找不到时明确报出安装方法。
 */
async function loadEsbuild() {
  const candidates = []
  const push = (dir) => {
    const main = join(dir, 'lib', 'main.js')
    if (existsSync(main)) candidates.push(main)
  }
  push(join(PACKAGE_ROOT, 'node_modules', 'esbuild'))
  const explicit = process.env.ESBUILD_PATH
  if (explicit !== undefined && explicit.length > 0) push(resolve(explicit))

  for (const path of candidates) {
    try {
      const mod = await import(pathToFileURL(path).href)
      return mod.default ?? mod
    } catch {
      // 换下一个候选；只有全都不行才报错。
    }
  }
  throw new Error(
    '找不到 esbuild。装一个即可（构建期依赖，不参与运行）：\n'
    + `  cd ${PACKAGE_ROOT} && pnpm add -D esbuild\n`
    + '或者把 ESBUILD_PATH 指向一个已安装的 esbuild 包目录。',
  )
}

/**
 * `.css` → 注入样式标签的虚拟模块（对齐官方预设 `styleInjectionModule`）。
 *
 * 幂等：同一 tagId 已有标签就不重复插（插件被换掉再装回来时，标签可能还在）。
 * 属性名 `data-plugin` / `data-plugin-css` 是模块系统的认领依据，**逐字不可改**。
 * @param id - 包名（写进 `data-plugin`）。
 * @param css - 已编译的样式文本。
 * @param tagId - 标签身份（写进 `data-plugin-css`）。
 * @returns 虚拟模块源码。
 */
function styleInjectionModule(id, css, tagId) {
  return [
    `const css = ${JSON.stringify(css)};`,
    `const tagId = ${JSON.stringify(tagId)};`,
    "if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') === null) {",
    "  const tag = document.createElement('style');",
    `  tag.dataset.plugin = ${JSON.stringify(id)};`,
    '  tag.dataset.pluginCss = tagId;',
    '  tag.textContent = css;',
    '  document.head.appendChild(tag);',
    '}',
    'export {};',
  ].join('\n')
}

/**
 * esbuild 插件：把 `.css` 解析成上面那个虚拟 JS 模块。
 * @param id - 包名（写进 `data-plugin`）。
 * @returns esbuild 插件。
 */
function cssInjectionPlugin(id) {
  const namespace = 'dsh-css'
  return {
    name: 'dsh-css-injection',
    setup(build) {
      build.onResolve({ filter: /\.css$/ }, (args) => {
        const file = resolve(dirname(args.importer === '' ? ENTRY : args.importer), args.path)
        // Relative virtual path: the source map must not carry machine-specific absolute paths.
        return { path: `./${basename(file)}`, namespace, pluginData: { file } }
      })
      build.onLoad({ filter: /.*/, namespace }, args => ({
        // 内容全在 JS 里，物理样式文件必须显式登记为依赖（增量构建/watch 才不漏）。
        watchFiles: [args.pluginData.file],
        loader: 'js',
        resolveDir: dirname(args.pluginData.file),
        contents: styleInjectionModule(
          id,
          readFileSync(args.pluginData.file, 'utf8'),
          `${id}/${basename(args.pluginData.file)}`,
        ),
      }))
    },
  }
}

/** 工厂信封（与官方预设产物逐字同形）。 */
const BANNER = [
  'window.__ModuleLoader__.load({',
  `\tid: ${JSON.stringify(PLUGIN_ID)},`,
  '\tfactory: (require) => {',
  '\t\tvar module = { exports: {} };',
  '\t\tvar exports = module.exports;',
  '\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
  '',
].join('\n')

/** 信封收口：交回 `module.exports`，闭掉 factory 与 load。 */
const FOOTER = [
  '',
  '\t\treturn module.exports;',
  '\t}',
  '});',
  '',
].join('\n')

/**
 * 构建一次。
 * @param esbuild - esbuild 模块。
 * @returns `{ size, metafile }`。
 */
async function build(esbuild) {
  const result = await esbuild.build({
    entryPoints: [ENTRY],
    outfile: OUT_FILE,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    // ★`automatic` 才会把 JSX 编译成 `react/jsx-runtime`（平台种子之一）；
    //   旧式 `classic` 会 emit `React.createElement`，那需要 `React` 在作用域里。
    jsx: 'automatic',
    external: PLATFORM_MODULES,
    sourcemap: 'external',
    sourcesContent: true,
    minify: false,
    legalComments: 'inline',
    // 内联依赖里可能有 `process.env.NODE_ENV` 之类的探测；不 define 会在浏览器抛。
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.env.MODE': '"production"',
    },
    banner: { js: BANNER },
    footer: { js: FOOTER },
    plugins: [cssInjectionPlugin(PLUGIN_ID)],
    logLevel: 'warning',
    metafile: true,
  })
  return { size: readFileSync(OUT_FILE).byteLength, metafile: result.metafile }
}

/**
 * 工厂可执行性冒烟：假窗口 + 假 require 表，真实执行 factory。
 *
 * 为什么值得单跑：语法正确 ≠ 工厂能执行。客户端半边一炸就是**浏览器启动期**报错，
 * 比页面空白更贵；而这类问题静态检查全绿（ASI 调用陷阱就属于这一类）。
 * @param bundlePath - 产物路径。
 * @param expectedExports - 必须存在的导出名。
 * @returns `{ ok, detail }`。
 */
async function smokeFactory(bundlePath, expectedExports) {
  const registered = new Map()
  const styles = []
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = {
    __ModuleLoader__: { load: (entry) => { registered.set(entry.id, entry.factory) } },
  }
  globalThis.document = {
    head: { appendChild: () => {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({
      dataset: {},
      style: {},
      set textContent(value) { styles.push(value) },
    }),
  }
  try {
    await import(`${pathToFileURL(bundlePath).href}?smoke=${Date.now()}`)
    if (!registered.has(PLUGIN_ID)) return { ok: false, detail: `产物没有注册 ${PLUGIN_ID}` }
    const stub = {}
    for (const spec of PLATFORM_MODULES) {
      stub[spec] = new Proxy({}, { get: (_target, prop) => (typeof prop === 'string' ? () => null : undefined) })
    }
    stub['react'] = {
      createElement: () => null,
      useState: (value) => [value, () => {}],
      useEffect: () => {},
      useMemo: (fn) => fn(),
      useRef: (value) => ({ current: value }),
      useCallback: (fn) => fn,
    }
    stub['react/jsx-runtime'] = {
      jsx: () => null,
      jsxs: () => null,
      Fragment: () => null,
    }
    const exportsObject = registered.get(PLUGIN_ID)((spec) => {
      if (spec in stub) return stub[spec]
      throw new Error(`工厂 require 了模块表里没有的 "${spec}"`)
    })
    for (const key of expectedExports) {
      if (!(key in exportsObject)) return { ok: false, detail: `导出缺 ${key}` }
    }
    if (styles.length === 0) return { ok: false, detail: '样式没有随 factory 注入' }
    const missing = [...REQUIRED_CSS_CLASSES, 'szgmc-status-badge'].filter(name => !styles.join('\n').includes(`.${name}`))
    if (missing.length > 0) return { ok: false, detail: `样式缺类名：${missing.join(', ')}` }
    return { ok: true, detail: `导出 ${Object.keys(exportsObject).join(', ')}；注入样式 ${String(styles[0].length)} 字符` }
  } catch (error) {
    return { ok: false, detail: `${error.constructor.name}: ${error.message}` }
  } finally {
    globalThis.window = previousWindow
    globalThis.document = previousDocument
  }
}

const esbuild = await loadEsbuild()
const { size, metafile } = await build(esbuild)
const smoke = await smokeFactory(OUT_FILE, ['name', 'inject', 'apply'])

const inputs = Object.keys(metafile.inputs).filter(path => !path.includes('node_modules')).sort()
const outputs = Object.keys(metafile.outputs)
const jsOutputs = outputs.filter(path => path.endsWith('.js'))
const cssOutputs = outputs.filter(path => path.endsWith('.css'))
// 外部化自检：产物真正 `require` 出去的说明符集合（去重）。
// ★必须恰好来自平台种子表 —— 多一个 = 运行期 `require missed the module table`；
//   少一个 = 该库被内联，出现重复实例（React hooks 直接炸）。
const externals = [...new Set(jsOutputs.flatMap(path => metafile.outputs[path].imports
  .filter(item => item.external === true)
  .map(item => item.path)))].sort()
const drift = externals.filter(spec => !PLATFORM_MODULES.includes(spec))

console.log(`built ${OUT_FILE}`)
console.log(`  size      ${(size / 1024).toFixed(1)} KiB`)
console.log(`  inputs    ${String(inputs.length)} modules (excl. node_modules)`)
console.log(`  outputs   ${outputs.join(', ')}`)
console.log(`  externals ${externals.length ? externals.join(', ') : '(none)'}`)
console.log(`  smoke     ${smoke.ok ? 'PASS' : 'FAIL'}  ${smoke.detail}`)

let failed = !smoke.ok
if (drift.length > 0) {
  console.error(`FAIL 产物 require 了平台表以外的模块：${drift.join(', ')}`)
  failed = true
}
if (cssOutputs.length > 0) {
  console.error(`FAIL 产出了独立样式文件（应为虚拟模块内联）：${cssOutputs.join(', ')}`)
  failed = true
}
// 组件必须真的被打进去（只看大小会漏掉「入口忘了 import 组件」这种静默失败）。
if (!readFileSync(OUT_FILE, 'utf8').includes('szgmc-root')) {
  console.error('FAIL 产物里没有找到设置页组件（入口可能漏了引用）')
  failed = true
}
if (failed) process.exitCode = 1
