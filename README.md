# qflarebot-plugin-gamewatch

QFlareBot **游戏雷达**插件：提供 **Steam 现价/史低查询与降价订阅**、**Minecraft / Steam / HTTP / 自定义 Probe 游戏服状态查询与上下线监控**，以及统一的 **Agent 工具协议（`apiVersion: 5`）**。

- **零第三方运行时依赖**：纯 TypeScript + Web `fetch`，极低冷启动 CPU 与打包体积。
- **Workers Free Tier 友好**：无中间件、D1 `WITHOUT ROWID` + 批量 UPSERT、定时任务错峰单阶段执行并内置软子请求预算（32/tick、主动推送上限 8/tick、游戏服单轮 8 服轮转），空闲分钟仅 1 次轻量元数据读。
- **内置安全防线**：严格 SSRF 防护（拦截回环、内网、链路本地、云元数据、特殊用途 IPv6、超长前导零 IPv4 变形、非 http(s) 协议及内网重定向）、所有 API Key 均声明 `writeOnly: true`、推送连续失败 5 次自动暂停订阅。

## 功能与指令

### Steam 价格与降价订阅

| 指令 | 别名 | 说明 |
| --- | --- | --- |
| `/steam <游戏名\|AppID>` | — | 查询现价、折扣与史低（多候选时展示前 5 项交互按钮，点选查看完整价格卡并一键订阅） |
| `/steam 订阅 <游戏名\|AppID> [目标价\|史低\|打折]` | `/steam sub` | 订阅降价推送，支持任意打折、平/新史低、低于目标价（如 `150`） |
| `/steam 退订 <AppID\|游戏名>` | `/steam unsub`、`/steam del` | 取消当前会话的指定游戏订阅 |
| `/steam 列表` | `/steam list` | 查看当前会话全部 Steam 订阅与缓存现价 |

> **多级高可用 Steam 查询链路**：默认优先直连免密钥的 Steam 官方 Web API 网关（`api.steampowered.com` 的 `IStoreQueryService/SearchSuggestions/v1` 与 `IStoreBrowseService/GetItems/v1`），规避 `store.steampowered.com` 对 Cloudflare Workers 节点的 403 拦截；主通道异常时自动降级到 `store.steampowered.com`（携带标准浏览器请求头），若配置了免费的 IsThereAnyDeal API Key 还可作为第三级搜索与现价兜底并解锁精确 Steam 历史最低价（自动缓存 `appid -> itad_id`）。如遇特定边缘节点仍受限，亦可配置可选的 `steam_proxy_url` 公网代理模板。

### 游戏服状态与上下线监控

| 指令 | 别名 | 说明 |
| --- | --- | --- |
| `/srv <别名\|地址> [bedrock\|steam\|http\|probe]` | `/服`、`/mc` | 立即查询服务器实时在线状态、人数、玩家列表、版本、地图与 MOTD |
| `/srv 订阅 <别名> <地址> [类型] [events]` | `/服 订阅`、`/srv sub` | 订阅状态与人数变更推送（示例：`/srv 订阅 我的MC mc.example.com mc_java status,join`） |
| `/srv 退订 <别名>` | `/服 退订`、`/srv unsub` | 取消指定别名的游戏服监控 |
| `/srv 列表` | `/服 列表`、`/srv list` | 查看当前会话已订阅的游戏服及最近探测状态 |

支持 5 种探测类型（全部基于 HTTPS `fetch`，适配 Cloudflare Workers 无原生 UDP 限制）：
- `mc_java`：优先 `api.mcstatus.io`，异常时自动降级 `api.mcsrvstat.us`
- `mc_bedrock`：优先 `api.mcstatus.io` Bedrock 接口，异常时自动降级 `api.mcsrvstat.us`
- `steam`：配置 Steam Web API Key 时查 `IGameServersService/GetServerList`（含实时人数与地图）；留空降级为免密钥 `ISteamApps/GetServersAtAddress`
- `http`：探测公网 HTTP(S) 状态接口，自动解析常见 JSON 在线/人数字段并校验重定向防 SSRF
- `probe`：对接自建 GameDig HTTP 桥接服务（配置 `custom_probe_url` 与可选 Bearer Token）

> **自建 HTTP Probe 安全提示**：虽然插件会对用户输入的服务器地址做静态 SSRF 校验，但在 Cloudflare Workers 侧无法预知公网域名的 DNS 解析结果（如 DNS 重绑定指向内网）。部署自建 GameDig HTTP 桥接服务时，请务必在桥接服务端对 DNS 解析后的目标 IP 再次执行内网/回环/元数据段拦截，并开启 Bearer Token 鉴权。

支持 3 类监控事件：
- `status`：上下线切换通知（离线内置 **连续 2 次探测失败防抖**，消除网络抖动误报）
- `join`：在线人数 `0 -> >0` 时发送“有人上线啦”通知（附玩家名单）
- `empty`：在线人数 `>0 -> 0` 时发送“全员下线了”通知

## 配置项

| 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `steam_country` | `CN` | Steam 商店区域（`CN` / `HK` / `TW` / `US` / `JP`） |
| `steam_proxy_url` | `""` | 选填，Steam API 公网 `http(s)://` 反向代理模板（支持 `{url}` 占位符或自动追加 `?url=`，自动执行 SSRF 防护与禁用重定向跟随） |
| `itad_api_key` | `""` | 选填（密钥），IsThereAnyDeal API Key，用于精确 Steam 史低及第三级搜索/现价兜底 |
| `steam_web_api_key` | `""` | 选填（密钥），Steam Web API Key，用于查询 Steam 游戏服实时人数与地图 |
| `custom_probe_url` | `""` | 选填，自定义 GameDig HTTP Probe 接口地址 |
| `custom_probe_token` | `""` | 选填（密钥），自定义 Probe 的 Bearer 鉴权 Token |
| `steam_poll_minutes` | `60` | Steam 订阅轮询间隔（15–720 分钟） |
| `server_poll_minutes` | `5` | 游戏服监控轮询间隔（2–60 分钟） |
| `max_subs_per_target` | `20` | 单个群/单聊最大订阅数（1–100，Steam 与游戏服各计） |
| `notify_cooldown_hours` | `24` | Steam 新促销提醒冷却时间（1–168 小时；同一轮折扣只推一次，若再降价立即提醒，促销结束后冷却期内防止波动刷屏） |
| `request_timeout_ms` | `6000` | 单次外部 API 请求超时（1500–15000 毫秒） |

## Agent 工具（`core.tools`）

本插件导出 `gamewatch` 服务并声明 4 个统一工具，可供任意支持 `core.tools` 的 Agent 插件直接发现和调用：

1. `gamewatch.steam_price`（只读）：按关键词或 AppID 查询 Steam 现价、折扣与史低。
2. `gamewatch.steam_subscribe`（写操作，支持 `idempotencyKey` 幂等）：为当前会话新增、退订或列出 Steam 降价订阅。
3. `gamewatch.server_status`（只读）：按已订阅别名或公网地址查询游戏服实时状态。
4. `gamewatch.server_subscribe`（写操作，支持 `idempotencyKey` 幂等与 SSRF 校验）：为当前会话新增、退订或列出游戏服监控。

## 本地开发与验证

```bash
npm install
npm run typecheck
npm test
npm run build
npm run sync
```

## License

MIT © 2026 clown145
