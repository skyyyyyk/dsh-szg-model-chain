# dsh-szg-model-chain

[English](README.en.md) | 中文

DeepSeek Harness 插件的「多模型使用顺序」：主模型**额度耗尽、鉴权失效或能力不兼容**时，
按配置的备用链自动切到下一个模型，并在**同一个打开的回合内继续执行**。
切换只改运行态：不写配置、不改默认模型、不动用户选中的模型。

- 适用宿主：`dsh` >= 0.2.0-rc.2（已在 0.3.0-rc.2 上运行验证）
- 插件版本：0.1.5
- 许可：MIT

## 它做什么

| 场景 | 行为 |
|---|---|
| 主模型 QUOTA / AUTH / 能力不兼容 | 按链切到下一条，同一回合重试该步 |
| 瞬时错误（429 限速、5xx、超时、断流） | **不切换**，交给宿主既有退避重试 |
| 上下文超限、图片需要卸载 | **不切换**，交给宿主原生压缩/卸载后重试 |
| 工具参数 JSON 被模型写坏 | **不切换**，原路有界重试（与 `EMPTY_RESPONSE` 同口径） |
| 用户手动换模型 | 插件立即完全交出控制权 |

行为保证：

- **每轮开始先回主模型**：额度恢复后自然回归。
- **回合结束即收口**：`turn/end`（含手动暂停）清掉降级态，并把会话所选的模型写回触发前的 origin。
- **不永久改变用户选择**：不调用 `sessionController.selectModel()`，不修改全局默认模型。
- **拒绝无证据的降级**：未识别的失败码不切换，宁可如实失败。

## 安装

### 通过 DSH 插件管理器（推荐）

```bash
dsh plugin --profile web add github:skyyyyyk/dsh-szg-model-chain
```

安装后重启 DSH（组合层新增的插件行不会热加载）。随后在
**设置 → 多模型顺序** 里开启功能、编辑备用链。

### 从本地 checkout 安装

```bash
node scripts/install-into-profile.mjs --profile web
# 预演：node scripts/install-into-profile.mjs --profile web --dry-run
# 卸载：node scripts/install-into-profile.mjs --profile web --uninstall
```

脚本会按「依赖声明 → pnpm 链接 → 组合层条目」的顺序修改 profile，并在修改前备份到
`$DSH_HOME/szg-model-chain/backups/mount-<时间戳>/`。同样需要重启宿主。

## 配置

设置页（**设置 → 多模型顺序**）里只有两件大事：

- **开关**：「额度不足时自动切换模型」。
- **备用链**：有序列表，每项是 `provider` + `model`（可选 `reasoningEffort`）。
  整条链是一次性替换语义；空链等于「不切换」。

常用配置项（均有默认值）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；工具/设置页的开关写入 `chain.json` |
| `maxEntries` | `12` | 备用链条目上限 |
| `wsMaxRetries` | `2` | WebSocket 断线后、同模型有界重试次数 |
| `wsInitialDelayMs` | `250` | 上述重试的初始退避 |
| `capabilityTimeoutMs` | `8000` | 读取模型目录等能力探测的超时 |
| `egressGuard` | `true` | 本地代理不可达时自动改直连（见下） |
| `toolCallIndexRepair` | `true` | 上游把并行 tool-call 塞进同一 `index` 时按 `id` 重编号 |
| `dshHome` | 空 | 数据目录；空则依次取 `$DSH_HOME`、`~/.dsh` |

工具：

| 工具 | 用途 |
|---|---|
| `model_chain_status` | 查看开关、链路、累计切换次数、最近切换记录、当前降级会话 |
| `model_chain_set` | 改开关/整条链（支持 `provider\|model` 字符串或对象数组） |
| `model_chain_reset` | 让某会话或全部会话立刻回主模型 |

## 何时切换：失败分类

判据分三档，顺序即优先级。

**不切（瞬时类）**：`EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`、
`HTTP_408`、`HTTP_429`。这些交给宿主的退避重试。

**不切（专属恢复）**：`CONTEXT_WINDOW_EXCEEDED`、`CONTEXT_LENGTH_EXCEEDED`、
`IMAGE_OFFLOAD_REQUIRED`。压缩/卸载比换模型更正确。

**不切（模型生成问题）**：带 `Tool call "..."` + `Received arguments:` 信封的
`MALFORMED_RESPONSE` —— 这是模型这一发把工具参数写坏了，原路有界重试即可；
参数原文不参与分类，也不会因为参数里出现 `workspace` 之类的词误伤账号。

**切（此路不通）**：`QUOTA`、`ACCOUNT_QUOTA`、`AUTH`、`MISSING_CREDENTIAL`、
`INVALID_CREDENTIAL`、`NO_ADAPTER`、`UNKNOWN_MODEL`、`INVALID_CONFIG`、`INVALID_REQUEST`、
`UNSUPPORTED_CONTENT`、`UNSUPPORTED_OPTION`、`UNSUPPORTED_REASONING_EFFORT`、
`INVALID_RESPONSE`、`INVALID_REPLAY_STATE`，以及报文能明确证明的额度/鉴权拒绝。

`PI_AI_ERROR` 与普通 `HTTP_4xx` 不会无条件降级：结合上游结构、错误码和状态码判断；
「每分钟请求/token 配额」按限速处理，不当作计费额度。

## 工作原理

插件只通过宿主公开的扩展点接线，不改内核：

| 扩展点 | 作用 |
|---|---|
| `agent/request-error` | 判定「此路不通」→ 切下一条 → 返回 `{ kind: 'retry' }`，内核在同一打开回合内重跑该步 |
| `agent/pre-step` | 回合起点复位（`step === 1` 或回合号变化）：清降级态与尝试记录 |
| `session/event` | `assistant/message` 确认候选成功；`turn/end` 收掉降级态并把会话模型选择写回 origin；`model/selection` 区分用户手动切换与插件写回 |
| `agent/request` | 请求侧把降级目标落到 `LlmCallConfig`；已复位但请求头停在备用模型时拉回起始路由 |

多账号支持：同一条链条目可以指向同一模型的不同账号路由（`route` / `route2`）。
起始账号进入冷却时优先回**同族的另一个可用账号**，而不是把会话留在另一家的备用模型上。

### 出站代理守卫（egress）

如果宿主通过 `HTTPS_PROXY` + `NODE_USE_ENV_PROXY=1` 走本地代理，而代理进程退出，
所有走代理的供应商请求都会在连接阶段失败，且官方 SDK 会把原因压成一句
`Connection error.`。`egressGuard` 会：

1. 只对「策略上本来就要走代理」的 URL 做一次 TCP 探针；
2. 代理不可达时，用内置直连实现发这一次请求（重定向、压缩、流式、AbortSignal）；
3. 真实请求仍以连接类错误失败时，标记代理不可达并立即重试一次。

直连供应商、`NO_PROXY`、本地地址不受影响。代理不可达且无法直连时返回
`424` 的纯文本可归因错误（`x-dsh-egress: proxy-unreachable`）。

## 数据与隐私

数据目录：`$DSH_HOME/szg-model-chain/`（可用 `dshHome` 覆盖）。

| 文件 | 内容 |
|---|---|
| `chain.json` | 开关与有序链（原子写） |
| `switches.jsonl` | 切换审计，append-only；超过阈值自动压缩 |
| `failures.jsonl` | 失败证据：时间、会话 id、回合/步、provider、分类、原因、截断后的上游报文 |
| `egress-failures.log` | 直连兜底失败的诊断行 |

失败报文落盘前会过脱敏与截断（Bearer token / API key / 账号密码字段替换为 `[REDACTED]`，最多 500 字符）。
不记录系统提示词、完整请求体或工具参数全文。

## 兼容性与已知边界

- 依赖宿主的 `LlmFailure.code` 契约；上游适配器若把额度错误归一化成别的码，分类会落到
  「未知 → 不切换」。这是有意的保守选择。
- 只覆盖经过 DSH agent loop 的模型调用；绕过 agent loop 的直连调用不经过本插件。
- 回合内切换只对「同一打开的回合」生效；新回合从主模型重新开始。
- 0.3.0 起 `connection` 服务没有了 `requestRejection`，本插件的数据面依赖宿主的命名路由
  统一鉴权（默认 `auth='required'`），不另外实现来源校验。

## 开发

```bash
# 测试：Node 24，官方包可由 DSH 运行时提供
node tests/run-all.mjs

# 如果测试进程找不到官方包，指向一个包含 @deepseek-ai/* 的目录：
#   DSH_OFFICIAL_PACKAGES=/path/to/node_modules/@deepseek-ai
# 或设置 DSH_INSTALL_DIR / DSH_HOME，解析钩子会自行查找。

# 浏览器半边的构建（需要 esbuild）
pnpm add -D esbuild
node scripts/build_client.mjs
# esbuild 不在仓库内时：ESBUILD_PATH=/path/to/esbuild node scripts/build_client.mjs
```

测试覆盖链语义、配置存储、失败分类、多账号冷却、请求接线、代理守卫与客户端渲染契约；
所有规格都可在无网络环境下运行。

## License

MIT. 见 [LICENSE](LICENSE)。
