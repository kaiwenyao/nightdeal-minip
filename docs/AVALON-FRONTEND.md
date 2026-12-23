# Avalon Frontend Guide

本文档描述当前小程序阿瓦隆实现。Avalon 已完整对齐当前 Go 版 NightDeal 网页（`web/src/App.tsx`、`web/src/GameView.tsx`、`web/src/types.ts`）的规则、交互与通信协议。

## 1. 已实现范围与边界

已实现：

- 昵称 + emoji 头像免注册会话（`POST /api/session`），不使用旧 `/api/auth/login` 微信登录或 OSS 头像上传。
- 本地加密存储 `avalon_session` Cookie，HTTP 与原生 WebSocket 手动携带 Cookie；重启小程序经 `GET /api/me` 恢复身份与 `room_code` 自动回原房间座位。
- 4 位数字房间号、建房/入房可选密码、密码错误与限流错误透传。
- 大厅：座位顺序与在线/离线状态、房主标识与房主离线自动转移后的 `host_id`、房主点盾牌后用“往前/往后一位”排座、莫德雷德/奥伯伦/湖中仙女开关、`config_warning` 与仙女人数建议提示、房间密码设置/修改/清除、两步确认踢人、离开房间（二次确认）、离线玩家禁开局提示、5–10 人与角色不匹配错误展示。
- 完整对局：`role_reveal`（按住查看身份与视野 + 确认进度）、`propose`、`vote`（未结算只在盾牌旁标记谁已投，不显示投了什么）、`quest`（好坏人相同按钮、左右顺序每轮随机、规则说明所有人常驻 + 好人失败本地拦截且不出现专属提示 + 双失败规则提示）、`lady`（选人后再确认查验 + 按住查看仅自己可见的结果）、`assassinate`、`game_over`（胜负原因、任务失败票数、提案历史票型展开、全员身份公开、房主回大厅再来一局、非房主离开）。
- 对局内房主两步确认作废本局（`abort_game`）、弱网/断线自动重连、20s 心跳与回前台探测、被踢或房间关闭提示并回到首页。

不在本次范围：

- 微信 `wx.login` 接入 Go 后端、真实头像图片上传。
- SGS 业务逻辑与旧工具模块的修改或迁移（SGS 页面只调整过样式和模板，`.ts` 未动；线上旧 NestJS 已停用，SGS 联机后端在线上不可用是既有事实）。

## 2. 入口与页面状态机

`pages/game-select` 点击阿瓦隆进入 `/pages/avalon/avalon`（SGS 入口仍跳 `/pages/index/index?gameType=SGS`）。

Avalon 采用与网页一致的**单页状态机**而非拆成多个小程序页面跳转，好处是整个房间/对局生命周期共享一条 WebSocket 连接和一份服务端 `Snapshot`，开局/回大厅/作废/结算离开都不会因换页关连接导致在线状态抖动或多页面同步竞态。

`data.pageMode` 取值：

| `pageMode` | 条件 | 展示内容 |
| --- | --- | --- |
| `loading` / `syncing` | 初始检查中，或已知在原房间但首个快照未到 | 加载提示 |
| `enter` | 无有效会话与本地 Cookie | 昵称 + emoji 头像选择，进入阿瓦隆 |
| `restoring` | 本地有 Cookie 但 `/api/me` 因网络/5xx 暂未取得用户 | 重试连接（同时 WS 也在尝试救回会话），或二次确认后放弃本地会话重新进入 |
| `home` | 已登录但未在房间 | 资料编辑、创建房间、加入房间 |
| `lobby` | `room.status === 'lobby'` | 大厅与设置 |
| `game` | `room.status === 'playing'` 且收到 `game` | 完整对局视图 |

## 3. 会话与 HTTP 协议

| 用途 | 方法与路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| 建立/复用会话 | `POST /api/session` | `{ nickname, avatar }` | `{ user, room_code }`；新会话带 `Set-Cookie` |
| 恢复身份与所在房间 | `GET /api/me` | - | `{ user, room_code }`（未登录 401） |
| 修改资料 | `PATCH /api/me` | `{ nickname, avatar }` | `{ user }`（`PATCH` 在当前 d.ts 枚举缺失处做了局部类型断言，运行时支持） |
| 创建房间 | `POST /api/rooms` | `{ password }` | `{ code }`（密码≤32字符） |
| 加入房间 | `POST /api/rooms/:code/join` | `{ password }` | `{ code }` |

Cookie 处理要点（`avalon-protocol.ts`、`avalon-client.ts`）：

1. 从 `wx.request` 的 `res.header['set-cookie']` 或 `'Set-Cookie'`（字符串或数组）中只截取 `avalon_session=<token>` 键值对，丢弃 `Path`/`Expires`/`HttpOnly` 等属性。
2. 校验 token 格式后通过 `wx.setStorage({ encrypt: true })` 存入独立 key `avalon_web_session_cookie_v1`，不读取也不覆盖 SGS 的 `nd_token`。
3. 发请求时 header **只放一个小写 `cookie` 键**（实测同时放 `Cookie` 和 `cookie` 两个键会产生重复 Cookie 头导致服务端 401）。
4. 服务端在已有有效 Cookie 时 `POST /api/session` 会复用用户并**不再下发 `Set-Cookie`**——客户端此时保留原 Cookie，不清空。
5. 新建/复用会话成功后强制重开 WS 以新 Cookie 握手；401 响应清理本地 Cookie 并回到昵称进入页，网络错误或 5xx **不清理 Cookie**（保留座位，提供重试恢复）。

## 4. 原生 WebSocket `/ws` 协议与连接状态机

不使用旧 Socket.IO 封装（`utils/socket.ts` 仅供 SGS）。使用 `wx.connectSocket` 返回的 `SocketTask` 实例回调（不用全局 `wx.onSocket*`），避免多连接事件串扰。

服务端下行 JSON：

- `{"type":"state","data":Snapshot}`：`data` 为按当前观看者裁剪后的完整 `Snapshot`（`{ me, room, game }`），是**唯一权威状态来源**。
- `{"type":"error","message":"中文原因"}`：展示为 6 秒可点按关闭的错误横幅，不清空当前 `Snapshot`。

客户端上行 WS 消息：

| 场景 | 消息 |
| --- | --- |
| 心跳/同步触发 | `{"type":"ping"}`（服务端回一次全量 `state`） |
| 房间设置 | `{"type":"update_settings", ...}`（只传改动字段：`mordred`/`oberon`/`lady` 布尔，或 `password` 字符串） |
| 排座 | `{"type":"reorder_seats","user_ids":[全部玩家 id 按新顺序]}` |
| 踢人 | `{"type":"kick_player","target_id"}` |
| 离开 | `{"type":"leave_room"}` |
| 开局 | `{"type":"start_game"}` |
| 作废回大厅 | `{"type":"abort_game"}` |
| 结算再来一局 | `{"type":"back_to_lobby"}` |
| 身份确认 | `{"type":"confirm_role"}` |
| 队长组队 | `{"type":"propose_team","member_ids":[...]}` |
| 公投 | `{"type":"vote_team","approve":true|false}` |
| 任务出牌 | `{"type":"play_quest_card","success":true|false}` |
| 仙女查验 | `{"type":"inspect_player","target_id"}` |
| 刺杀 | `{"type":"assassinate","target_id"}` |

连接生命周期与容错（对齐网页 `App.tsx`）：

- 握手 `10s` 未打开 → 强制换连接；`onClose` → `1.2s` 后自动重连。
- `20s` 心跳：连接打开时发 `ping` 探测，4s 无回包 → 换新连接；页面 `onShow` / 回前台触发 `probe(3000)`。
- 非 `ping` 操作发出后 `5s` 内没有任何服务端消息 → 提示「操作可能未送达，请检查网络后重试」并强制重连拉取全量 `Snapshot`，**绝不自动重发原操作**；连续点击不推迟首次计时。
- `task.send` 异步 `fail` 回调或同步异常 → 立即提示发送失败，不在本地锁死按钮。
- 每次连接分配递增 `connSeq` 并校验当前 `sock` 引用：旧连接迟到或延迟回调（`open`/`message`/`close`）一律忽略，不覆盖新连接状态。
- 页面隐藏（`onHide`）立即把 `holdRole`/`holdLady` 置 false（盖住身份与仙女结果）。

## 5. 大厅与对局交互规则

### 5.1 大厅

- 所有房主操作通过 `/ws` 发送，本地只记录两步踢人确认的 `kickId`（修改后立即用 `refreshLobbyView` 重算视图），服务端推送 `Snapshot` 后更新玩家列表；被踢目标已不在列表时自动清空 `kickId`。
- 排座箭头把完整新顺序 `user_ids` 发给服务端；边界由 `moveSeatOrder` 与 `disabled` 样式双重控制，`onMoveSeat` 也校验房主身份与下标范围。
- 奥伯伦开关禁用条件与网页一致：`!isHost || (人数 < 7 && 未勾选)`（已勾选但人数掉到 7 人以下时允许房主关闭）。
- 离线玩家时显示中文提示并禁用开始按钮（`startDisabled`）；5–10 人及角色组合不匹配交给服务端校验，拒绝原因经 WS `error` 横幅原样展示。

### 5.2 对局各阶段

| 阶段 | 服务端权限字段 | 客户端行为与隐私规则 |
| --- | --- | --- |
| `role_reveal` | `can_confirm_role`、`role_confirmed_cnt` | 身份卡默认盖住，`touchstart` 显示、`touchend`/`touchcancel` 隐藏（不切换持久显示）；只展示 `my_role` 与 `my_role.vision`；确认后显示 X/Y 进度与各玩家 ✓ 状态 |
| `propose` | `can_propose`、`team_size`、`reject_count` | 队长点选成员（满员后再点新人会提示先点掉一位，不会替换），未选满人数禁用提交按钮；不做本地乐观推进，等服务端切到 `vote`；`reject_count === 4` 显示第 5 次否决警告 |
| `vote` | `can_vote`、`proposal.voted_count`、`proposal.pending_ids` | 只展示已投人数与未投名单，不展示谁投了什么（服务端此时也不下发个人票向）；以 `can_vote` 判断能否投票，发送后不本地乐观置位 |
| `quest` | `can_play_quest`、`my_quest_submitted`、`required_fails` | 好人与坏人渲染完全相同的「成功」「失败」两个按钮；好人选「失败」点确认只显示本地提示「这张牌现在不能出，请重新选择」，**绝不发送**也不触发服务端错误横幅；重进页面或重连靠 `can_play_quest`/`my_quest_submitted` 恢复状态 |
| `lady` | `can_inspect`、`lady.inspectable_ids`、`lady.my_checks` | 仅 `inspectable_ids` 内目标可点查验；查验结果只发给当时持有人（服务端保证），客户端仅把 `lady.my_checks` 放进独立卡片并**按住才显示、松手隐藏** |
| `assassinate` | `can_assassinate` | 仅刺客可见目标选择与确认按钮（其余人看到讨论等待提示） |
| `game_over` | `winner`、`win_reason`、`all_roles` | 显示胜负与中文原因、全员身份（`all_roles`）与任务失败票数，不公开谁出过失败票；`proposals_history` 在结算后展示每次提案的赞成票数并支持逐条展开每人票型；房主 `back_to_lobby`，非房主可 `leave_room` 回首页另建/加入 |

通用交互约定：

- **500ms 防误触冷却**：`phaseKey`（`phase:round:(proposal?.attempt ?? reject_count)`）变化时重置本地选择与 `selected` 等输入，并把 `cooldownUntil` 设为 `now + 500ms`；投票、出牌、仙女查验、回大厅按钮在冷却内 `is-disabled` 且 handler 侧再次校验，冷却结束由页面定时器自动重算视图解锁。
- **牌局记录**：在桌子下方一直可见，列出已完成任务（成败、失败票数、出任务的人）与已结算提案；点开提案可看队长、队伍、赞成与否决名单（来自服务端结算后公开的 `votes`）。
- **圆桌布局**：自己固定在正下方，其余按座位顺时针排开（`seatStyle`）；操作按钮固定在底部。盾牌颜色只区分座位；红蓝只表示阵营和任务成败；投票用白票/黑票。
- **图片与字体**：盾牌 SVG 在 `assets/avalon`，路径由数据拼出，所以必须留在 `project.config.json` 的 `packOptions.include` 里，否则“过滤无依赖文件”会在上传时丢掉它们。标题与数字字体是 `utils/avalon-fonts.ts` 里的子集，**新增标题文案若用到新字，需要重新生成子集**，否则该字回退为系统宋体；许可见 `docs/ASSET-LICENSES.md`。
- **离开/被踢区分**：用户主动点 `leave_room` 时置 `expectedLeave = true`，收到 `room: null` 后静默回首页；非预期收到 `room: null`（被踢或房间关闭）显示明确提示横幅并回首页（保留 `me` 会话，可立即重新加入）。
- **Skyline 原生 `<button>` 宽度陷阱**：实测 Skyline 中原生 `<button>` 会忽略类上 `width` 保持约 184px 默认宽，多个按钮排在一行会挤爆 flex 行导致昵称区宽度变 0。因此页面内样式按钮统一用 `<view class="av-btn ...">` 配合 `is-disabled` 类与 handler 守卫，纯前端事件绑定稳定可控。
- **`ActiveProposal` 字段差异**：服务端 `vote` 阶段 `proposal` 含 `pending_ids`/`voted_count`，进入 `quest` 后 `proposal` 只有 `round/attempt/leader_id/member_ids`。`avalon-types.ts` 将二者声明为可选字段，`buildGameView` 全部做空数组兜底（有回归单测覆盖）。

## 6. 测试说明

1. **单元测试**（`npm test`，Node 内置 `node:test`，零新增依赖）：用 `tsconfig.test.json` 把 `miniprogram/utils/avalon-*.ts` 编译到 gitignore 的 `.test-build/` 后运行 `tests/*.test.mjs`，覆盖 Cookie 提取与存储、帧解析、视图映射、防偷看字段守卫、好人失败本地拦截、客户端状态机（重连/心跳/超时/旧连接隔离/异步发送失败）以及 `quest` 阶段 proposal 缺字段回归。
2. **集成测试**（`npm run test:integration`）：针对本地运行的 Go `nightdeal` 服务（PostgreSQL）运行，多个客户端直接复用 `AvalonClient`（Node `fetch` + 带 Cookie header 的原生 `WebSocket`），并混入按网页原生 `fetch`/`WebSocket` 协议直连的客户端同房对局：
   - S1 会话/密码错误提示/设置权限拒绝/排座/配置警告/离线禁开局/杀进程重启回房/踢人重入；
   - S2 网页协议房主 + 4 个小程序客户端同房打完（刺杀梅林成功、结算离开保留结果、回大厅）；
   - S3 7 人莫德雷德+仙女、投票进度隐私、仙女权限与查验结果隔离、第 4 轮 2 失败规则（1 张失败票成功）、刺杀失败好人获胜；
   - S4 连续 5 次否决坏人获胜 + 历史票型公开 + 再来一局 + 非房主作废被拒与房主作废成功；
   - S5 抓包绕过前端给好人发失败牌被服务端拒绝，全程快照字段隐私审计 0 泄露；
   - S6 短房主超时实例（`HOST_TRANSFER_TIMEOUT=3s`）房主掉线自动转移与重连不抢回房主。
