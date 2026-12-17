/**
 * 本插件测试入口：串行跑全部规格并汇报（非 0 退出码 = 有失败）。
 *
 * ## 两类规格，两种跑法
 *
 * · **纯逻辑**（`chain.spec` / `store.spec`）——直接 `node <file>` 即可，不碰宿主。
 * · **需要宿主包**（`wiring.spec`）——源码 import 了 `@deepseek-ai/dsh-llm` 等官方包，
 *   它们只存在于宿主的解析图里。这类规格必须经 `with-hooks.mjs` 跑（它先注册解析钩子
 *   再 import 规格），否则 `node` 直接跑会 `ERR_MODULE_NOT_FOUND`。
 *
 * 判定方式：读源码里有没有 `@deepseek-ai/` 静态导入（比维护一张名单可靠——新增规格
 * 不会因为「忘了登记」而静默跑错方式）。
 *
 * 跑法：`node tests/run-all.mjs`
 *
 * @module dsh-szg-model-chain/tests/run-all
 */

import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const specs = readdirSync(here)
  .filter((name) => name.endsWith('.spec.mjs'))
  .sort()

let failed = 0
for (const spec of specs) {
  const file = join(here, spec)
  // ★一律经 `with-hooks.mjs` 跑，不做「这个规格需不需要钩子」的判断：
  //   官方包是**传递依赖**（wiring.spec 只 import `../src/index.ts`，而后者才 import
  //   `@deepseek-ai/dsh-llm`），任何静态检测都抓不全——早期用「源码里出现过
  //   @deepseek-ai/」判断，结果 wiring.spec 被误判成「不需要」，直接跑就 ERR_MODULE_NOT_FOUND。
  //   钩子对「不认识」的说明符原样交回默认解析，所以对纯逻辑规格零副作用。
  console.log(`\n══ ${spec} ══`)
  try {
    const out = execFileSync(process.execPath, [join(here, 'with-hooks.mjs'), file], {
      encoding: 'utf8',
      stdio: 'pipe',
      cwd: here,
    })
    process.stdout.write(out)
  } catch (error) {
    // 规格失败时子进程非 0 退出：stdout 里仍有完整报告，照原样打出来。
    process.stdout.write(String(error.stdout ?? ''))
    process.stderr.write(String(error.stderr ?? ''))
    failed += 1
  }
}

console.log(`\n总计：${String(specs.length)} 个规格，${String(failed)} 个失败`)
if (failed > 0) process.exitCode = 1
