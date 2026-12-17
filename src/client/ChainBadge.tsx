/** Session-scoped failover reading beside the composer statistics. */
import type { HostObservable, InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChainLinkState } from './link.ts'
import './badge.css'

export interface ChainBadgeInjected {
  hooks: { chainState: HostObservable<ChainLinkState> }
}

type Props = PropsRuntime<'conversation.composer.dock'> & InjectFace<ChainBadgeInjected>

/** Render only confirmed failover for this occurrence's Session. */
export function ChainBadge({ sessionId, useChainState }: Props) {
  const state = useChainState(value => value)
  if (state.status !== 'ready' || state.data?.enabled !== true) return null
  const current = state.data.sessions.find(row => row.sessionId === sessionId)
  if (!current || current.activeIdx < 1 || !current.activeEntry) return null
  const route = `${current.activeEntry.provider} · ${current.activeEntry.model}`
  const text = `多模型使用顺序功能已开启 · 当前使用模型为顺位 ${current.activeIdx} · ${route}`
  return <span className="szgmc-status-badge" role="status" aria-live="polite"
    title={current.reasoningNote ? `${text}\n${current.reasoningNote}` : text} data-chain-fired="1" data-chain-ordinal={current.activeIdx}
    data-chain-session={sessionId}>{text}</span>
}
