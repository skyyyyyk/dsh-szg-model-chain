/**
 * 多模型使用顺序 · 浏览器半边入口。
 *
 * 只做两件事：建一条宿主链路（`./link.ts`），把 {@link ModelChain} 注册进 `settings.section`。
 *
 * 为什么是 `settings.section`：这是一个**完整配置页**（开关 + 有序链编辑器 + 运行态表），
 * 需要独立内容区；`settings.general.item` 只是一行紧凑偏好，装不下它。
 * 与「用量报表」同一取舍（那边也是 `settings.section`）。
 *
 * 链路建在 `apply` 而不是组件里：页面里只该有一条 SSE 连接与一套计时器。链路由插件
 * fiber 拥有（`ctx.effect` 释放），组件重挂载不会重连；组件要的数据经 inject 的
 * `hooks` 隔间进来（渲染器按来源身份缓存绑定，组件只看到 `useChainState`）。
 *
 * @module dsh-szg-model-chain/client
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// ui-slots 是槽位/服务本体（没有独立 client 半边），声明直接从包根引入。
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { createChainLink } from './link.ts'
import { ChainBadge, type ChainBadgeInjected } from './ChainBadge.tsx'
import { ModelChain, type ModelChainInjected } from './ModelChain.tsx'

/** Cordis 插件名（与宿主半边同名，loader 诊断用）。 */
export const name = 'szg-model-chain'

/** 客户端硬依赖：`slots`（设置页注册位）。 */
export const inject = ['slots']

/**
 * 槽位注册所需的最小形状。
 *
 * `ctx.get('slots')` 的静态类型在客户端半边是宽松的，直接用会触发一批 `no-unsafe-*`；
 * 这里用结构型约束把实际用到的两个方法写清楚（与 token-report / 桌宠同一手法）。
 */
interface SlotsLike {
  /** 等目标槽位被声明后再注册（apply 顺序不受约束）。 */
  inject(slot: string, setup: () => void): void
  /** 注册一个槽位条目。 */
  register(options: {
    name: string
    id: string
    order: number
    label: string
    inject: () => ModelChainInjected | ChainBadgeInjected
  }, component: unknown): void
}

/**
 * 注册多模型使用顺序设置页。
 * @param ctx - 客户端插件上下文。
 */
export function apply(ctx: Context): void {
  const slots = ctx.get('slots') as unknown as SlotsLike | undefined
  if (slots === undefined) {
    console.warn('[szg-model-chain] slots 服务缺席，设置页未注册')
    return
  }
  const link = createChainLink()
  slots.inject('conversation.composer.dock', () => {
    slots.register({
      name: 'conversation.composer.dock',
      id: 'szg-model-chain-status',
      order: 20,
      label: '多模型使用顺序',
      inject: (): ChainBadgeInjected => ({ hooks: { chainState: link.state } }),
    }, ChainBadge)
  })
  ctx.effect(() => () => { link.dispose() }, 'szg-model-chain:host link')
  slots.inject('settings.section', () => {
    slots.register(
      {
        name: 'settings.section',
        id: 'szg-model-chain',
        // 排在其他设置页之后：这是运行期降级配置，不抢导航首位。
        order: 62,
        label: '多模型顺序',
        inject: (): ModelChainInjected => ({
          hooks: { chainState: link.state },
          chainSave: (enabled, entries) => link.save(enabled, entries),
          chainLoadCapabilities: (provider, model, force) => link.loadCapabilities(provider, model, force),
          chainReset: (sessionId) => { link.reset(sessionId) },
          chainLoadModels: (provider, force) => { link.loadModels(provider, force === true) },
        }),
      },
      ModelChain,
    )
  })
}
