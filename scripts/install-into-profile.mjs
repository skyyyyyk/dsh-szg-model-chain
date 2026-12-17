/**
 * 把本插件装进一个 dsh profile（或从里面拆掉）。**幂等**：重复跑不会重复插条目。
 *
 * 用法：
 * ```
 * node scripts/install-into-profile.mjs                 # 装进 $DSH_HOME/profiles/desktop
 * node scripts/install-into-profile.mjs --dry-run       # 只说要改什么，不动文件
 * node scripts/install-into-profile.mjs --uninstall     # 拆掉（依赖 + 条目 + 链接）
 * ```
 *
 * ## 它改哪三个文件，为什么是这个顺序
 *
 * | 顺序 | 文件 | 改什么 | 为什么排在这 |
 * |---|---|---|---|
 * | 1 | `package.json` | 加一条 `"dsh-szg-model-chain": "link:<本插件目录>"` | 先声明依赖，pnpm 才有东西可链 |
 * | 2 | `node_modules/dsh-szg-model-chain` | 由 `pnpm install` 建 junction | 解析不到模块时，条目加了也只会「加载失败」 |
 * | 3 | `cordis.patch.yml` | 追加一个 `- insert:` 条目 | **最后才挂**：前两步就绪后再挂，失败面最小 |
 *
 * ## 三条纪律
 *
 * 1. **先备份后改**：三个文件都先复制到 `$DSH_HOME/szg-model-chain/backups/mount-<时间戳>/`；
 * 2. **写前先校验**：改完的 patch 文件先过 `js-yaml`，解析不过就整批放弃（原文件不动）；
 * 3. **逐字节写入**：全程 `readFileSync(...,'utf8')` / `writeFileSync(...,'utf8')`，
 *    不做任何换行转换（混合行尾文件被统一换行 =
 *    全量假 diff，实测踩过两次）。
 *
 * @module dsh-szg-model-chain/scripts/install-into-profile
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

/** 本插件包名（依赖键、条目名、发现标识都用它）。 */
const PACKAGE = 'dsh-szg-model-chain'
/** patch 层里的条目 id。 */
const ENTRY_ID = 'szg-model-chain'
/** 本插件目录（脚本在 <包根>/scripts 下）。 */
const PACKAGE_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))

/**
 * 找一个**能直接 spawn** 的 pnpm 调用方式。
 *
 * ★Windows 两个坑（实测）：① `pnpm` 在 PATH 里只是 `pnpm.ps1`，Node 的 spawn 既不补
 * PATHEXT 也不读 `.ps1`（报 ENOENT）；② 换成 `pnpm.cmd` 也不行——Node 出于
 * CVE-2024-27980 的加固，**不带 shell 时拒绝执行 `.cmd`/`.bat`**（报 EINVAL）。
 * 所以这里不走 shell，直接用本进程的 node 跑 pnpm 的 JS 入口。
 * @param override - `--pnpm` 给的显式路径（可为空）。
 * @returns `{ command, prefix, describe }`；找不到时 command 为空串。
 */
function resolvePnpm(override) {
  const candidates = []
  if (typeof override === 'string' && override.length > 0) candidates.push(override)
  const appData = process.env.APPDATA ?? ''
  if (appData.length > 0) candidates.push(join(appData, 'npm', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'))
  if (process.env.npm_config_prefix !== undefined && process.env.npm_config_prefix.length > 0) {
    candidates.push(join(process.env.npm_config_prefix, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { command: process.execPath, prefix: [candidate], describe: `node ${candidate}` }
  }
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe'
    if (existsSync(comspec)) return { command: comspec, prefix: ['/c', 'pnpm'], describe: 'cmd /c pnpm' }
  }
  return { command: '', prefix: [], describe: '' }
}

/**
 * 解析命令行参数。
 * @param argv - `process.argv.slice(2)`。
 * @returns 选项。
 */
function parseArgs(argv) {
  const options = { profile: 'desktop', dryRun: false, uninstall: false, help: false, pnpm: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--profile') { options.profile = argv[index + 1] ?? ''; index += 1 } else if (arg === '--dry-run') { options.dryRun = true } else if (arg === '--uninstall') { options.uninstall = true } else if (arg === '--pnpm') { options.pnpm = argv[index + 1] ?? ''; index += 1 } else if (arg === '--help' || arg === '-h') { options.help = true }
  }
  return options
}

const USAGE = [
  '用法：node scripts/install-into-profile.mjs [--profile <名>] [--dry-run] [--uninstall] [--pnpm <路径>]',
  '默认 profile：desktop（$DSH_HOME/profiles/<名>）',
  `本插件目录：${PACKAGE_DIR}`,
].join('\n')

/** 解析 dsh home（与宿主半边同一套口径：显式 > 环境变量 > ~/.dsh）。 */
function dshHome() {
  const env = (process.env.DSH_HOME ?? '').trim()
  if (env.length > 0) return resolve(env.replace(/^~(?=$|[\\/])/, homedir()))
  return resolve(homedir(), '.dsh')
}

/** 时间戳（备份目录名）。 */
function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${String(now.getFullYear())}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * 要追加的 patch 条目原文（缩进按 patch 文件层级：insert 里的条目在 4 空格）。
 * @returns 待拼接文本（以换行开头，便于直接贴到文件末尾）。
 */
function entryText() {
  return [
    '',
    '# 多模型使用顺序（dsh-szg-model-chain）：主模型「额度不足 / 鉴权失效 /',
    '# 被上游拒绝」时，按配置顺序自动切到下一个备用模型，本回合继续执行。',
    '#  - 挂载点：agent/request（换路由）+ agent/request-error（触发切换并返回 retry）',
    '#    + agent/pre-step（回合起点回主模型、注入降级通知），全部 prepend 到最外层。',
    '#  - 不切：限流 / 5xx / 超时 / 传输抖动 / 空响应（交给官方 dsh-llm-retry 自己退避），',
    '#    以及上下文超限 / 图片需卸载（交给官方 compaction / image-offload）。',
    '#  - 切换只改运行态、**绝不回写配置**；每轮起点先回主模型（额度恢复即自然回归）。',
    '#  - 数据落 $DSH_HOME/szg-model-chain/{chain.json, switches.jsonl}；',
    '#    设置页：设置 → 多模型顺序（链编辑器 + 运行态 + 最近切换记录）。',
    '#  - 3 个工具：model_chain_status / model_chain_set / model_chain_reset。',
    '#  - ★新增条目不被 patchReload 热更新——需要重启 dsh 才生效（改 client bundle 则热更新即可）。',
    '- insert:',
    `    - id: ${ENTRY_ID}`,
    `      name: '${PACKAGE}'`,
    '      config:',
    '        enabled: true',
    '        # 留空 = 取进程的 DSH_HOME',
    "        dshHome: ''",
    '        # 链条目上限（内置硬上限 12）',
    '        maxEntries: 12',
    '        heartbeatMs: 25000',
    '        recentSwitches: 20',
    '        auditCompactAt: 2000',
    '        auditKeep: 500',
    '',
  ].join('\n')
}

const options = parseArgs(process.argv.slice(2))
if (options.help) {
  console.log(USAGE)
  process.exit(0)
}

const home = dshHome()
const profileDir = resolve(home, 'profiles', options.profile)
const manifestFile = join(profileDir, 'package.json')
const patchFile = join(profileDir, 'cordis.patch.yml')
const backupDir = join(home, 'szg-model-chain', 'backups', `mount-${stamp()}`)

console.log(`DSH_HOME   : ${home}`)
console.log(`profile    : ${profileDir}`)
console.log(`模式       : ${options.uninstall ? '卸载' : '安装'}${options.dryRun ? '（dry-run，不写文件）' : ''}`)
console.log('')

if (!existsSync(manifestFile)) {
  console.error(`✗ profile 不存在：${manifestFile}`)
  process.exit(2)
}

// ── 读现状 ─────────────────────────────────────────────────────────────────
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
manifest.dependencies = manifest.dependencies ?? {}
const patchText = readFileSync(patchFile, 'utf8')
const alreadyLinked = typeof manifest.dependencies[PACKAGE] === 'string'
const alreadyMounted = new RegExp(`^\\s*-\\s*id:\\s*['"]?${ENTRY_ID}['"]?\\s*$`, 'm').test(patchText)

console.log(`依赖已声明 : ${alreadyLinked ? '是' : '否'}`)
console.log(`条目已挂载 : ${alreadyMounted ? '是' : '否'}`)
console.log('')

const spec = `link:${PACKAGE_DIR.replace(/\\/g, '/')}`
const changes = []

if (!options.uninstall) {
  if (!alreadyLinked) changes.push(`package.json：+ "${PACKAGE}": "${spec}"`)
  if (!alreadyMounted) changes.push(`cordis.patch.yml：追加 - insert:（id: ${ENTRY_ID}）`)
} else {
  if (alreadyLinked) changes.push(`package.json：- "${PACKAGE}"`)
  if (alreadyMounted) changes.push(`cordis.patch.yml：移除 id: ${ENTRY_ID} 的条目`)
}

if (changes.length === 0) {
  console.log('✓ 无事可做（已经是目标状态）')
} else {
  console.log('将要改动：')
  for (const line of changes) console.log(`  · ${line}`)
}
console.log('')

if (options.dryRun || changes.length === 0) {
  console.log(options.dryRun ? '（dry-run：未写入任何文件）' : '')
  process.exit(0)
}

// ── 备份 ───────────────────────────────────────────────────────────────────
mkdirSync(backupDir, { recursive: true })
for (const file of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml']) {
  const source = join(profileDir, file)
  if (existsSync(source)) copyFileSync(source, join(backupDir, file))
}
console.log(`✓ 已备份到 ${backupDir}`)

// ── 改 package.json ────────────────────────────────────────────────────────
if (!options.uninstall) {
  manifest.dependencies[PACKAGE] = spec
} else {
  delete manifest.dependencies[PACKAGE]
}
// 依赖键按字母序排：manifest 是人手维护的，顺序稳定才好 diff。
const ordered = {}
for (const key of Object.keys(manifest.dependencies).sort()) ordered[key] = manifest.dependencies[key]
manifest.dependencies = ordered
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log('✓ package.json 已更新')

// ── 同步 node_modules ──────────────────────────────────────────────────────
//
// ★顺序很重要：**先**把模块链好，**再**挂条目。反过来的话，patch 条目一落地 HMR
// 就会去 import 一个 node_modules 里还不存在的包 —— 条目当场变成「加载失败」，
// 而且要等下一次重启才会被重新尝试。
console.log('')
console.log('→ 同步 node_modules（pnpm install，全部是 link: 依赖，不联网）')
const pnpm = resolvePnpm(options.pnpm)
if (pnpm.command === '') {
  console.error('✗ 没找到可用的 pnpm。请用 --pnpm <pnpm.cjs 路径> 指定，或手工跑：')
  console.error(`  cd "${profileDir}" && pnpm install`)
  process.exit(5)
}
console.log(`  使用：${pnpm.describe}`)
try {
  execFileSync(pnpm.command, [...pnpm.prefix, 'install', '--ignore-scripts'], { cwd: profileDir, stdio: 'inherit' })
  console.log('✓ pnpm install 完成')
} catch (error) {
  console.error(`✗ pnpm install 失败：${error instanceof Error ? error.message : String(error)}`)
  console.error(`  可以手工重试：cd "${profileDir}" && pnpm install`)
  process.exit(5)
}

// ── 改 cordis.patch.yml（写前先自校验） ────────────────────────────────────
if (!options.uninstall && !alreadyMounted) {
  const next = patchText.replace(/\n*$/, '\n') + entryText()
  try {
    yaml.load(next)
  } catch (error) {
    console.error(`✗ 追加后的 patch 文件解析不过，已放弃写入：${error instanceof Error ? error.message : String(error)}`)
    console.error('  （package.json 已经改了；需要回退就从上面的备份目录复制回去）')
    process.exit(4)
  }
  writeFileSync(patchFile, next, 'utf8')
  console.log('✓ cordis.patch.yml 已追加条目')
}

if (options.uninstall && alreadyMounted) {
  const lines = patchText.split('\n')
  const start = lines.findIndex((line) => new RegExp(`^\\s*-\\s*id:\\s*['"]?${ENTRY_ID}['"]?\\s*$`).test(line))
  // 条目嵌在 `- insert:` 里：往回找父级，整块摘掉（留空壳会让装载器报错）。
  let from = start
  for (let index = start - 1; index >= 0; index -= 1) {
    if (/^\s*-\s*insert:\s*$/.test(lines[index])) { from = index; break }
    if (/^\s*-\s*id:/.test(lines[index])) break
  }
  let to = from + 1
  while (to < lines.length) {
    const line = lines[to]
    if (line.trim().length === 0) { to += 1; continue }
    if (/^\S/.test(line) && !/^\s/.test(line)) break
    to += 1
  }
  while (to > from + 1 && (lines[to - 1] ?? '').trim().length === 0) to -= 1
  // 连带摘掉紧邻其上的说明注释（本插件自己写的段头）。
  while (from > 0 && /^\s*#/.test(lines[from - 1])) from -= 1
  const next = [...lines.slice(0, from), ...lines.slice(to)].join('\n')
  try {
    yaml.load(next)
  } catch (error) {
    console.error(`✗ 摘除后的 patch 文件解析不过，已放弃写入：${error instanceof Error ? error.message : String(error)}`)
    process.exit(4)
  }
  writeFileSync(patchFile, next, 'utf8')
  console.log('✓ cordis.patch.yml 已移除条目')
}

console.log('')
if (!options.uninstall) {
  console.log('✓ 安装完成。★重启 dsh（桌面应用）后，设置 → 多模型顺序 会出现本页。')
  console.log('  回滚：把备份目录里的三个文件复制回 profile，再跑一次 pnpm install。')
} else {
  console.log('✓ 已拆掉。★重启 dsh 后生效。')
}
console.log(`  备份目录：${backupDir}`)
