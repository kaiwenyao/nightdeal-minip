import type { GameState, Me, RoomState } from './avalon-types'
import { AVATARS, phaseKeyOf, updateCooldown } from './avalon-protocol'

export const PHASE_NAMES: Record<string, string> = {
  role_reveal: '查看身份',
  propose: '组队',
  vote: '全员投票',
  quest: '任务出牌',
  lady: '湖中仙女',
  assassinate: '刺杀梅林',
  game_over: '本局结束',
}

export interface AvalonGameLocalUi {
  holdRole: boolean
  holdLady: boolean
  selected: string[]
  questPick: boolean | null
  pickFull: boolean
  /** 两张牌本轮是否左右对调：旁人不能凭拇指位置猜出了哪张 */
  cardsFlipped: boolean
  ladyPick: string
  assassinPick: string
  confirmAbort: boolean
  expandedProposal: string
  cooldownKey: string
  cooldownUntil: number
}

export function initialGameLocalUi(now = 0): AvalonGameLocalUi {
  return {
    holdRole: false,
    holdLady: false,
    selected: [],
    questPick: null,
    pickFull: false,
    cardsFlipped: false,
    ladyPick: '',
    assassinPick: '',
    confirmAbort: false,
    expandedProposal: '',
    cooldownKey: '',
    cooldownUntil: now + 500,
  }
}

/** 阶段/轮次/提案切换时重置本地选择与冷却；覆盖服务端推送但不由本地乐观推进阶段。 */
export function syncGameLocalUi(ui: AvalonGameLocalUi, game: GameState, now: number, rand: () => number = Math.random): AvalonGameLocalUi {
  const key = phaseKeyOf(game)
  if (key !== ui.cooldownKey) {
    return {
      ...ui,
      holdRole: false,
      holdLady: false,
      selected: [],
      questPick: null,
      pickFull: false,
      cardsFlipped: rand() < 0.5,
      ladyPick: '',
      assassinPick: '',
      confirmAbort: false,
      cooldownKey: key,
      cooldownUntil: now + 500,
    }
  }
  const cool = updateCooldown({ key: ui.cooldownKey, until: ui.cooldownUntil }, key, now)
  return { ...ui, cooldownKey: cool.key, cooldownUntil: cool.until }
}

/** 头像在协议里仍是 emoji，这里换成同一套单色兽形；不认识的头像返回空串，照原样显示文字。 */
export function beastSrc(avatar: string, ink = false): string {
  const i = AVATARS.indexOf(avatar)
  return i < 0 ? '' : `/assets/avalon/beast-${i + 1}${ink ? '-ink' : ''}.svg`
}

/** 盾牌下的名牌最多放约 6 个汉字宽；Skyline 的省略号不可靠，超出时自己截断。 */
export function shortName(name: string, max = 5.8): string {
  const width = (ch: string) => (/[\u0000-\u00ff]/.test(ch) ? 0.58 : 1)
  const chars = Array.from(name)
  if (chars.reduce((n, ch) => n + width(ch), 0) <= max) return name
  let used = 1
  let out = ''
  for (const ch of chars) {
    if (used + width(ch) > max) break
    used += width(ch)
    out += ch
  }
  return out + '…'
}

/** 座位在桌边的位置：自己永远坐在正下方，其余人按顺时针排开（与网页一致）。 */
export function seatStyle(index: number, meIndex: number, total: number): string {
  const crowded = total > 7
  const angle = Math.PI / 2 + ((index - Math.max(0, meIndex)) * 2 * Math.PI) / total
  const left = 50 + 40 * Math.cos(angle)
  const top = (crowded ? 46.5 : 47.5) + (crowded ? 39.5 : 38) * Math.sin(angle)
  return `left:${left.toFixed(2)}%;top:${top.toFixed(2)}%`
}

export interface LobbyLocalUi {
  pickedId: string
  confirmKick: boolean
}

export function buildLobbyView(me: Me, room: RoomState, ui: LobbyLocalUi) {
  const isHost = room.host_id === me.id
  const s = room.settings
  const count = room.players.length
  const missing = Math.max(0, 5 - count)
  const total = Math.max(count, 5)
  const meIndex = room.players.findIndex((p) => p.id === me.id)
  const offlineNames = room.players.filter((p) => !p.online).map((p) => p.nickname)

  const players = room.players.map((p, i) => ({
    id: p.id,
    seat: p.seat,
    nickname: p.nickname,
    avatar: p.avatar,
    online: p.online,
    style: seatStyle(i, meIndex, total),
    picked: isHost && ui.pickedId === p.id,
    shortName: shortName(p.nickname),
    isMe: p.id === me.id,
    beast: beastSrc(p.avatar),
    subText: !p.online ? '已离线' : p.id === room.host_id ? '房主' : '',
  }))
  const emptySeats = Array.from({ length: total - count }, (_, k) => ({
    key: `empty-${k}`,
    style: seatStyle(count + k, meIndex, total),
  }))

  const pickedIndex = isHost ? room.players.findIndex((p) => p.id === ui.pickedId) : -1
  const pickedPlayer = pickedIndex >= 0 ? room.players[pickedIndex] : null
  const tools = pickedPlayer
    ? {
      id: pickedPlayer.id,
      index: pickedIndex,
      title: `${pickedPlayer.seat} 号 ${pickedPlayer.nickname}`,
      canForward: pickedIndex > 0,
      canBackward: pickedIndex < count - 1,
      canRemove: pickedPlayer.id !== me.id,
      confirmKick: ui.confirmKick && pickedPlayer.id !== me.id,
    }
    : null

  const settings = [
    {
      key: 'mordred',
      label: '莫德雷德',
      desc: '坏人，梅林看不到他。5–6 人局替换莫甘娜，7 人起替换爪牙。',
      checked: !!s.mordred,
      disabled: !isHost,
    },
    {
      key: 'oberon',
      label: '奥伯伦',
      desc: count < 7
        ? (s.oberon ? '要 7 人以上才能用，请先关掉。' : '坏人，和同伙互不相识。7 人以上才能用。')
        : '坏人，和同伙互不相识，但梅林看得到他。替换爪牙。',
      checked: !!s.oberon,
      disabled: !isHost || (count < 7 && !s.oberon),
    },
    {
      key: 'lady',
      label: '湖中仙女',
      desc: '第 2、3、4 轮任务后，持有人查一人的阵营，再把仙女交给对方。',
      checked: !!s.lady,
      disabled: !isHost,
    },
  ]

  return {
    code: room.code,
    isHost,
    hasPassword: room.has_password,
    crowded: total > 7,
    players,
    emptySeats,
    tools,
    title: missing > 0 ? `还差 ${missing} 人` : offlineNames.length > 0 ? `${offlineNames.length} 人离线` : `${count} 人到齐`,
    hint: missing > 0 ? '5 到 10 人可以开局' : isHost ? '点盾牌可以调整座位' : '按座位顺序轮流当队长',
    configWarning: missing === 0 ? room.config_warning || '' : '',
    ladyHint: s.lady && count >= 5 && count < 7 ? `湖中仙女更适合 7 人以上，${count} 人也能开。` : '',
    settings,
    offlineWarning: offlineNames.length > 0
      ? `${offlineNames.join('、')} 离线了，${isHost ? '等人回来，或点盾牌移出房间，才能开局。' : '等人回来才能开局。'}`
      : '',
    startDisabled: missing > 0 || offlineNames.length > 0 || !!room.config_warning,
  }
}

export type LobbyViewModel = ReturnType<typeof buildLobbyView>

export function buildGameView(
  game: GameState,
  room: RoomState,
  me: Me,
  ui: AvalonGameLocalUi,
  now: number,
) {
  const isHost = room.host_id === me.id
  const actionLocked = now < ui.cooldownUntil
  const players = Array.isArray(game.players) ? game.players : []
  const total = players.length
  const playerOf = (id: string) => players.find((p) => p.id === id)
  const nameOf = (id: string) => {
    const p = playerOf(id)
    return p ? `${p.seat} 号 ${p.nickname}` : id
  }
  const nickOf = (id: string) => {
    const p = playerOf(id)
    return p ? p.nickname : id
  }
  const isRoleReveal = game.phase === 'role_reveal'
  const isPropose = game.phase === 'propose'
  const isVote = game.phase === 'vote'
  const isQuest = game.phase === 'quest'
  const isLady = game.phase === 'lady' && !!game.lady
  const isAssassinate = game.phase === 'assassinate'
  const isGameOver = game.phase === 'game_over'

  const questBoard = (Array.isArray(game.quest_board) ? game.quest_board : []).map((b) => ({
    round: b.round,
    size: b.team_size,
    status: b.status,
    note: b.status === 'success'
      ? '成功'
      : b.status === 'fail'
        ? `${b.fail_count ?? 0} 张失败`
        : b.double_fail
          ? '两败才败'
          : b.status === 'current' ? '本轮' : `第 ${b.round} 轮`,
  }))

  const vision = (Array.isArray(game.my_role.vision) ? game.my_role.vision : []).map((v) => ({
    id: v.id,
    seat: v.seat,
    avatar: v.avatar,
    beast: beastSrc(v.avatar),
    text: `${v.seat} 号 ${v.nickname}`,
    tag: v.tag,
  }))
  // 名单固定四行：旁人从面板的形状也看不出有没有视野
  const visionRows = Array.from({ length: Math.max(4, vision.length) }, (_, i) => vision[i]
    || { id: `blank-${i}`, seat: 0, avatar: '', beast: '', text: i === 0 ? '你没有额外视野' : '', tag: '' })

  const ladyChecks = game.lady && Array.isArray(game.lady.my_checks)
    ? game.lady.my_checks.map((c) => ({
      key: `lc-${c.round}-${c.target_id}`,
      text: `第 ${c.round} 轮，${c.target_name}`,
      factionLabel: c.faction_label,
    }))
    : []

  const proposal = game.proposal
  const proposalMembers = proposal && Array.isArray(proposal.member_ids) ? proposal.member_ids : []
  const pendingCount = proposal && Array.isArray(proposal.pending_ids) ? proposal.pending_ids.length : 0
  const history = game.proposals_history || []
  const quests = game.quests || []
  const lastProposal = history.length > 0 ? history[history.length - 1] : null
  const lastQuest = quests.length > 0 ? quests[quests.length - 1] : null

  // 刚投完的票翻在各人盾牌旁：被否决后重新组队，或通过后出任务时（服务端结算后才下发 votes）
  const shownVotes = lastProposal && lastProposal.round === game.round
    && (isQuest || (isPropose && game.reject_count > 0))
    ? lastProposal.votes || {}
    : null
  const voteLine = lastProposal ? `${lastProposal.approves} 赞成 ${total - lastProposal.approves} 否决` : ''
  let recap = ''
  if (isQuest && lastProposal) recap = `队伍通过，${voteLine}`
  else if (isPropose && game.reject_count > 0 && lastProposal) recap = `上次没通过，${voteLine}`
  else if ((isPropose || isLady) && lastQuest) {
    recap = `第 ${lastQuest.round} 轮${lastQuest.success ? '成功' : '失败'}，${lastQuest.fail_count} 张失败牌`
  }

  // 当前可点的是哪一种选择；空串表示这张桌只看不点
  const pickMode = game.can_propose ? 'propose' : game.can_inspect ? 'lady' : game.can_assassinate ? 'assassin' : ''
  const inspectable = game.lady && Array.isArray(game.lady.inspectable_ids) ? game.lady.inspectable_ids : []
  const highlighted = isPropose ? ui.selected : isVote || isQuest ? proposalMembers : isLady ? [ui.ladyPick] : isAssassinate ? [ui.assassinPick] : []
  const allRoles = game.all_roles || []
  const meIndex = players.findIndex((p) => p.id === me.id)

  const seats = players.map((p, i) => {
    const revealed = allRoles.find((r) => r.id === p.id)
    const vote = shownVotes ? shownVotes[p.id] : undefined
    return {
      id: p.id,
      seat: p.seat,
      avatar: p.avatar,
      beast: beastSrc(p.avatar),
      shortName: shortName(p.nickname),
      isMe: p.id === me.id,
      nickname: p.nickname,
      online: p.online,
      style: seatStyle(i, meIndex, total),
      picked: highlighted.includes(p.id),
      disabled: pickMode === 'lady' ? !inspectable.includes(p.id) : pickMode === 'assassin' ? p.id === me.id : false,
      isLeader: p.id === game.leader_id && !isGameOver,
      ballot: vote === undefined ? '' : vote ? 'yes' : 'no',
      done: (isRoleReveal && !!p.role_confirmed)
        || (isVote && !!p.voted)
        || (isQuest && proposalMembers.includes(p.id) && !!p.quest_played),
      subText: p.online ? '' : '离线',
      roleName: revealed ? revealed.role_name : '',
      team: revealed ? revealed.team : '',
    }
  })

  let centreText = ''
  if (isRoleReveal) centreText = `${game.role_confirmed_cnt}/${total} 人已看清`
  else if (isPropose) centreText = game.can_propose
    ? (ui.pickFull ? `已选满 ${game.team_size} 人，先点掉一位` : `你是队长，点盾牌选 ${game.team_size} 人`)
    : `等 ${nameOf(game.leader_id)} 选 ${game.team_size} 人`
  else if (isVote) centreText = pendingCount > 0 ? `同意这 ${proposalMembers.length} 人出任务吗？\n还有 ${pendingCount} 人没投` : '已全部投完'
  else if (isQuest) centreText = game.required_fails === 2 ? '这轮要 2 张失败牌才算失败' : '有 1 张失败牌，任务就失败'
  else if (isLady && game.lady) centreText = game.can_inspect ? '点一个人，查他的阵营' : `等 ${nameOf(game.lady.holder_id)} 查验`
  else if (isAssassinate) centreText = '坏人当面商量，由刺客动手'
  else if (isGameOver) centreText = (game.win_reason || '').replace('，', '，\n')

  const selectedCount = ui.selected.length

  return {
    phase: game.phase,
    actionLocked,
    roomCode: room.code,
    isHost,
    isRoleReveal,
    isPropose,
    isVote,
    isQuest,
    isLady,
    isAssassinate,
    isGameOver,

    questBoard,
    rejectText: `否决 ${game.reject_count}/5`,
    rejectPips: [1, 2, 3, 4, 5].map((n) => ({ n, on: n <= game.reject_count })),
    ladyText: game.lady && !isGameOver ? `仙女在 ${nameOf(game.lady.holder_id)}` : '',
    canAbort: isHost && !isGameOver,
    confirmAbort: ui.confirmAbort,

    crowded: total > 7,
    seats,
    pickMode,
    centreTitle: isGameOver
      ? (game.winner === 'good' ? '正义阵营获胜' : '邪恶阵营获胜')
      : PHASE_NAMES[game.phase] || game.phase,
    centreText,
    lastChance: (isPropose || isVote) && game.reject_count === 4,
    winner: isGameOver ? game.winner : '',
    recap: game.reject_count < 4 || isQuest || isLady ? recap.replace('，', '\n') : '',

    holdRole: ui.holdRole,
    myRoleName: game.my_role.name,
    roleTeam: game.my_role.team,
    roleTeamName: game.my_role.team_name,
    myRoleDesc: game.my_role.description,
    visionRows,
    hasLadyChecks: ladyChecks.length > 0,
    holdLady: ui.holdLady,
    ladyChecks,

    canConfirmRole: game.can_confirm_role,

    canPropose: game.can_propose,
    teamSize: game.team_size,
    selectedCount,
    proposeDisabled: selectedCount !== game.team_size || actionLocked,
    proposeLabel: selectedCount === game.team_size ? '提出这支队伍' : `还要选 ${game.team_size - selectedCount} 人`,

    hasProposal: isVote && !!proposal,
    pendingCount,
    canVote: !!game.can_vote,
    votedCount: proposal && typeof proposal.voted_count === 'number' ? proposal.voted_count : 0,

    canPlayQuest: game.can_play_quest,
    myQuestSubmitted: !!game.my_quest_submitted,
    // 好人与坏人看到完全相同的按钮结构
    questButtons: (ui.cardsFlipped ? [1, 0] : [0, 1]).map((i) => [
      { key: 'success', label: '成功', value: '1', selected: ui.questPick === true },
      { key: 'fail', label: '失败', value: '0', selected: ui.questPick === false },
    ][i]),
    questConfirmDisabled: ui.questPick === null || actionLocked,
    questConfirmLabel: ui.questPick === null ? '选一张牌' : '确认出牌',

    canInspect: game.can_inspect,
    ladyPickName: ui.ladyPick ? nameOf(ui.ladyPick) : '',
    ladyConfirmDisabled: !ui.ladyPick || actionLocked,

    canAssassinate: game.can_assassinate,
    assassinPickName: ui.assassinPick ? nameOf(ui.assassinPick) : '',
    assassinConfirmDisabled: !ui.assassinPick || actionLocked,

    hasHistory: quests.length > 0 || history.length > 0,
    questRecords: quests.map((q) => ({
      key: `q-${q.round}`,
      cls: q.success ? 'ok' : 'bad',
      title: `第 ${q.round} 轮任务${q.success ? '成功' : '失败'}`,
      detail: `${q.fail_count} 张失败牌，${(q.team_ids || []).map(nickOf).join('、')}`,
    })),
    proposalRecords: history.slice().reverse().map((p) => {
      const key = `${p.round}-${p.attempt}`
      const voted = (yes: boolean) => players.filter((gp) => !!(p.votes && p.votes[gp.id]) === yes).map((gp) => nameOf(gp.id)).join('、') || '没有人'
      return {
        key,
        expanded: ui.expandedProposal === key,
        title: `第 ${p.round} 轮第 ${p.attempt} 次提案`,
        outcome: `${p.approves} : ${total - p.approves} ${p.result === 'approved' ? '通过' : '否决'}`,
        lines: [
          { label: '队长', text: nameOf(p.leader_id) },
          { label: '队伍', text: (p.member_ids || []).map(nameOf).join('、') },
          { label: '赞成', text: voted(true) },
          { label: '否决', text: voted(false) },
        ],
      }
    }),
  }
}

export type GameViewModel = ReturnType<typeof buildGameView>
