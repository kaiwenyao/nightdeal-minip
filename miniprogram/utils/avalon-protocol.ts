import type { GameState, Snapshot, WsAction } from './avalon-types'

export const AVALON_BASE_URL = 'https://api.nightdeal.kaiwen.dev'
export const AVALON_WS_URL = 'wss://api.nightdeal.kaiwen.dev/ws'
export const AVALON_COOKIE_NAME = 'avalon_session'

export const AVATARS = [
  '🦉', '🦊', '🦁', '🐺', '🦅', '🐉', '🦄', '🐯', '🐸', '🐼', '🦌', '🐱', '🐨', '🦜', '🐢', '🐙',
]

const NICKNAMES = [
  '银盔骑士', '渡鸦旅人', '晨曦游侠', '红袍术士', '孤狼猎手', '铁盾卫士', '林间射手', '星光贤者',
  '白鸽信使', '黑曜剑客', '远山樵夫', '湖畔吟者', '风语者', '龙焰学徒', '雾都侦探', '琥珀商人',
]

export function randomNick(rand: () => number = Math.random): string {
  return NICKNAMES[Math.floor(rand() * NICKNAMES.length)] + Math.floor(rand() * 90 + 10)
}

export function randomAvatar(rand: () => number = Math.random): string {
  return AVATARS[Math.floor(rand() * AVATARS.length)]
}

export function isSessionCookiePair(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const prefix = AVALON_COOKIE_NAME + '='
  if (!value.startsWith(prefix)) return false
  return /^[A-Za-z0-9_-]{20,}$/.test(value.slice(prefix.length))
}

/** 从 wx.request 响应头提取 avalon_session=xxx（只取键值，不取 Path/Secure 等属性）。 */
export function extractSessionCookie(header: Record<string, unknown> | null | undefined): string | null {
  if (!header) return null
  let raw: unknown
  for (const key of Object.keys(header)) {
    if (key.toLowerCase() === 'set-cookie') {
      raw = header[key]
      break
    }
  }
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  for (const item of list) {
    if (typeof item !== 'string') continue
    for (const part of item.split(';')) {
      const candidate = part.trim()
      if (isSessionCookiePair(candidate)) return candidate
    }
  }
  return null
}

function normalizeBody(data: unknown): unknown {
  if (typeof data !== 'string') return data
  const trimmed = data.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return data
  }
}

export function extractErrorMessage(statusCode: number, data: unknown, fallback: string): string {
  const body = normalizeBody(data)
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const err = (body as Record<string, unknown>).error
    if (typeof err === 'string' && err.trim()) return err.trim()
  }
  const byStatus: Record<number, string> = {
    401: '登录已失效，请重新进入',
    403: '没有权限执行此操作',
    404: '请求的内容不存在',
    429: '操作过于频繁，请稍后再试',
    500: '服务器内部错误，请稍后再试',
    502: '服务暂时不可用，请稍后再试',
    503: '服务暂时不可用，请稍后再试',
  }
  return byStatus[statusCode] || fallback
}

export function networkErrorMessage(errMsg?: string): string {
  if (errMsg && /timeout/i.test(errMsg)) return '请求超时，请检查网络后重试'
  return '网络请求失败，请检查网络连接'
}

export type ServerFrame =
  | { type: 'state'; snapshot: Snapshot }
  | { type: 'error'; message: string }

export function parseServerFrame(raw: unknown): ServerFrame | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  if (obj.type === 'state' && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    return { type: 'state', snapshot: obj.data as Snapshot }
  }
  if (obj.type === 'error') {
    return {
      type: 'error',
      message: typeof obj.message === 'string' && obj.message.trim() ? obj.message : '操作被拒绝',
    }
  }
  return null
}

export function phaseKeyOf(game: GameState): string {
  const attempt = game.proposal ? game.proposal.attempt : game.reject_count
  return `${game.phase}:${game.round}:${attempt}`
}

/** 与网页一致：阶段/轮次/提案 key 变化时重新计 500ms 冷却。 */
export function updateCooldown(
  prev: { key: string; until: number },
  nextKey: string,
  now: number,
  durationMs = 500,
): { key: string; until: number } {
  return prev.key === nextKey ? prev : { key: nextKey, until: now + durationMs }
}

/** 队长选人：满员后再点新成员则替换最早选的一位（与网页一致）。 */
export function toggleMemberSelection(selected: string[], id: string, max: number): string[] {
  const idx = selected.indexOf(id)
  if (idx >= 0) {
    const next = selected.slice()
    next.splice(idx, 1)
    return next
  }
  if (max <= 0) return []
  if (selected.length < max) return [...selected, id]
  return [...selected.slice(1), id]
}

export function moveSeatOrder(userIds: string[], index: number, delta: number): string[] | null {
  const target = index + delta
  if (index < 0 || index >= userIds.length || target < 0 || target >= userIds.length) return null
  const order = userIds.slice()
  const tmp = order[index]
  order[index] = order[target]
  order[target] = tmp
  return order
}

export function buildProposeAction(memberIds: string[], teamSize: number, canPropose: boolean): WsAction | null {
  if (!canPropose || memberIds.length !== teamSize || new Set(memberIds).size !== teamSize) return null
  return { type: 'propose_team', member_ids: memberIds.slice() }
}

export function buildVoteAction(approve: boolean, canVote: boolean, actionLocked: boolean): WsAction | null {
  if (!canVote || actionLocked) return null
  return { type: 'vote_team', approve }
}

export type QuestSubmitResult =
  | { kind: 'send'; action: WsAction }
  | { kind: 'hint'; hint: string }
  | { kind: 'noop' }

/** 好人选失败只在本地提示、绝不发送（避免服务端报错横幅暴露阵营）。 */
export function resolveQuestSubmit(pick: boolean | null, team: 'good' | 'evil'): QuestSubmitResult {
  if (pick === null) return { kind: 'noop' }
  if (!pick && team === 'good') {
    return { kind: 'hint', hint: '这张牌现在不能出，请重新选择' }
  }
  return { kind: 'send', action: { type: 'play_quest_card', success: pick } }
}

export function buildInspectAction(
  targetId: string,
  canInspect: boolean,
  inspectableIds: string[],
  actionLocked: boolean,
): WsAction | null {
  if (!canInspect || actionLocked || !targetId || !inspectableIds.includes(targetId)) return null
  return { type: 'inspect_player', target_id: targetId }
}

export function buildAssassinateAction(targetId: string, canAssassinate: boolean): WsAction | null {
  if (!canAssassinate || !targetId) return null
  return { type: 'assassinate', target_id: targetId }
}
