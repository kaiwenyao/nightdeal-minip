# NightDeal Mini Program

NightDeal 微信小程序：阿瓦隆完整对齐 Go 版 NightDeal 网页的规则、交互与通信协议；三国杀（SGS）保留原有页面流程与纯前端工具页。

> - **阿瓦隆（已完整实现）**：昵称 + emoji 头像免注册进入，4 位房号、可选密码、排座与可选角色设置，以及按住查看身份与视野、组队、公投、任务、湖中仙女、刺杀、结算与再来一局全流程。后端使用 `https://api.nightdeal.kaiwen.dev`（WebSocket `wss://api.nightdeal.kaiwen.dev/ws`），与网页版同一后端、同一牌局协议，支持跨端同房游玩。
> - **SGS（保持原代码不动）**：`pages/index`、`pages/room`、`pages/room-settings`、`pages/game` 及旧工具模块仍按原逻辑保留。线上旧 NestJS 后端已停用（`nightdeal.kaiwen.dev` 现为 Go 服务），因此 SGS 联机接口在线上不可用；`sgs-tools`、`sgs-concepts` 等纯前端页面仍可正常打开。

## 1. 技术栈

| 组件 | 当前实现 |
| --- | --- |
| 平台 | 微信小程序原生工程 |
| 语言 | TypeScript |
| 渲染 | Skyline |
| 组件框架 | glass-easel |
| Avalon 网络 | `wx.request`（手动携带 `avalon_session` Cookie）+ `wx.connectSocket` 原生 `/ws` JSON 协议（`SocketTask`） |
| SGS 实时连接（旧代码未动） | 基于 `wx.connectSocket` 的 Socket.IO 协议封装 |
| 本地存储 | 微信加密 storage（Avalon Cookie 使用独立 key） |

## 2. 本地运行

### 2.1 前置条件

- 微信开发者工具
- Node.js 20+（仅运行单测与类型检查；跑集成测试脚本需 Node 24+，使用内置 `fetch`/`WebSocket`/`node:test`）
- 安装依赖：`npm install`（仅 `miniprogram-api-typings` 与 `typescript`，无新增运行时依赖）

### 2.2 在微信开发者工具中打开

1. 打开微信开发者工具，导入项目根目录（AppID 使用 `project.config.json` 中的配置）。
2. 等待开发者工具编译；小程序负责 TS/WXML/WXSS 编译。
3. **未配置合法域名前本地联调**：勾选「详情 → 本地设置 → 不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书」（或在本地私有的 `project.private.config.json` 中设 `setting.urlCheck: false`，该文件已 gitignore，不入库）。

Avalon 联调地址位于 `miniprogram/utils/avalon-protocol.ts`：

| 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `AVALON_BASE_URL` | `https://api.nightdeal.kaiwen.dev` | Avalon HTTP 接口根地址（REST `/api/*`） |
| `AVALON_WS_URL` | `wss://api.nightdeal.kaiwen.dev/ws` | Avalon 原生 WebSocket 地址 |

如需临时连本地 Go `nightdeal` 服务，可本地临时改为 `http://127.0.0.1:18080` 与 `ws://127.0.0.1:18080/ws` 并勾选不校验域名（不要提交临时地址）。旧 `utils/config.ts` 仅供 SGS 旧流程使用，Avalon 不读取。

## 3. 页面与流程

| 页面 | 说明 |
| --- | --- |
| `pages/game-select` | 冷启动首屏：点阿瓦隆进入 `pages/avalon/avalon`；点三国杀仍进入 `pages/index?gameType=SGS`；下方 SGS 工具入口不变 |
| `pages/avalon` | **阿瓦隆独立单页全流程**：按状态切换「输入昵称头像 / 恢复会话中 / 创建与加入房间 / 大厅与设置 / 完整对局」，同一页面生命周期内保持一个 WS 连接与一份 `Snapshot` |
| `pages/index`、`pages/room`、`pages/room-settings`、`pages/game` | 旧通用流程（现仅由 SGS 入口进入，Avalon 不再使用） |

Avalon 核心工具模块：

| 文件 | 职责 |
| --- | --- |
| `miniprogram/utils/avalon-types.ts` | 与网页 `web/src/types.ts` 对齐的 `Snapshot` / `GameState` 类型 |
| `miniprogram/utils/avalon-protocol.ts` | 地址常量、Cookie 提取、错误文案、WS 帧解析、纯动作守卫（含好人失败牌本地拦截） |
| `miniprogram/utils/avalon-session.ts` | 独立 key 的加密 Cookie 存储（`avalon_web_session_cookie_v1`） |
| `miniprogram/utils/avalon-client.ts` | 会话恢复、REST 请求、原生 `/ws` 连接状态机、心跳/重连/旧连接隔离（传输层可注入便于测试） |
| `miniprogram/utils/avalon-view.ts` | 大厅与对局的预计算视图模型与 500ms 阶段切换冷却计算 |

## 4. 检查与测试

```bash
# TypeScript 严格类型检查（无错误码退出）
npm run typecheck

# 纯逻辑与客户端状态机单元测试（不依赖微信运行时，零新增依赖）
npm test

# 针对真实 Go nightdeal 服务 + PostgreSQL 的多客户端集成与跨端互通测试（需 Node 24+）
npm run test:integration
```

集成测试默认连接：

- 主测试服务：`http://127.0.0.1:18080`（WS `ws://127.0.0.1:18080/ws`），可用 `AVALON_TEST_BASE_URL` / `AVALON_TEST_WS_URL` 覆盖。
- 房主超时转移测试服务（可选）：`http://127.0.0.1:18081`（`HOST_TRANSFER_TIMEOUT=3s` 启动），可用 `AVALON_TEST_FAST_HOST_BASE_URL` / `AVALON_TEST_FAST_HOST_WS_URL` 覆盖；未启动时 S6 自动跳过。

在 `nightdeal` Go 仓库中启动本地服务与 PostgreSQL 的示例：

```bash
# 在 nightdeal 仓库根目录（docker compose 默认启动 5432 的 avalon 库）
docker compose up -d postgres
go build -o /tmp/nightdeal-server ./cmd/server
PORT=18080 /tmp/nightdeal-server   # 默认 DATABASE_URL 即本机 docker compose 库
# 可选：另建一个测试库并用 HOST_TRANSFER_TIMEOUT=3s 启动到 18081，以启用集成测试 S6
```

## 5. 上线域名与后端版本要求

### 微信公众平台合法域名

小程序正式/体验版上线前，需在「微信公众平台 → 开发管理 → 服务器域名」配置：

| 类型 | 域名 |
| --- | --- |
| request 合法域名 | `https://api.nightdeal.kaiwen.dev` |
| socket 合法域名 | `wss://api.nightdeal.kaiwen.dev` |

Avalon 头像为 emoji 字符，不经 `wx.uploadFile` 上传，Avalon 流程不需要额外配置 `uploadFile` 域名。

### `api.nightdeal.kaiwen.dev` 与后端版本说明

- 当前集群里 `api.nightdeal.kaiwen.dev` 的 DNS、HTTPS 证书与 Ingress 已配置好，且与 `nightdeal.kaiwen.dev` 指向同一个 Go `nightdeal` 服务，无需新增 Ingress。
- Avalon 对齐的是当前 `nightdeal` `main` 网页协议（如 `kick_player` WS 动作、局部字段合并的 `update_settings` 等）。若线上 Pod 尚未升级到该版本（未在 Argo CD Sync），部分最新大厅动作在旧 Pod 上会返回「未知的操作类型」；在 Argo CD 对 `nightdeal` 执行 Sync 升级到当前 `main` 镜像后即可完整联调（Avalon 会话建立、建房入房、开局、身份确认、提案与投票等基础协议在当前线上 Pod 已实测可用）。

## 6. 文档

- [docs/AVALON-FRONTEND.md](./docs/AVALON-FRONTEND.md)：Avalon 协议映射、状态机、隐私规则与测试说明
- [FRONTEND-DESIGN.md](./FRONTEND-DESIGN.md)：整体前端结构与 SGS 旧页面说明
- [docs/wechat-auth.md](./docs/wechat-auth.md)：SGS 旧流程的微信登录与头像上传说明（Avalon 不使用该登录方式）
