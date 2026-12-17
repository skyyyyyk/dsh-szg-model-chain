/**
 * 测试引导：注册官方包解析钩子，再跑真正的规格文件。
 *
 * 用法：`node tests/with-hooks.mjs tests/wiring.spec.mjs`
 *
 * 为什么单独一层：`register()` 必须在规格文件**被 import 之前**完成注册；
 * 而规格文件里的 `import { apply } from '../src/index.ts'` 是静态导入，
 * 只能在注册之后再动态 import 它。
 *
 * @module dsh-szg-model-chain/tests/with-hooks
 */

import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

register('./resolve-hooks.mjs', pathToFileURL(`${resolve(import.meta.dirname)}/`))

const target = process.argv[2]
if (target === undefined) {
  console.error('用法：node tests/with-hooks.mjs <规格文件>')
  process.exit(2)
}
await import(pathToFileURL(resolve(target)).href)
