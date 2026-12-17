---
name: agent-bridge
description: Control the user's logged-in hark.com / muse.ai through the local agent-bridge Hub (no model in the loop) — list tasks/threads, read a thread, send a message and get the reply, read sessions. Use when asked to message, check, read or follow hark/muse, or when an agent needs the agent-bridge MCP/HTTP entry point or token.
---

# agent-bridge：经本机 Hub 控制 hark.com / muse.ai

Hub 是用户机器上的无模型 Node 服务（`http://127.0.0.1:3220`），通过 OpenCode Browse 操作用户浏览器（Edge / Firefox）里已登录的 hark / muse 页面。
**页面是真相**：读的是页面转录，发的是真实消息（以用户身份）。Hub 不存 token、不逆向站点协议。

## 1. 检查

```bash
curl -s http://127.0.0.1:3220/api/health        # 无需鉴权；有 JSON = Hub 在跑
```

Hub 由 supervisor 守护，挂了约 12 秒自动拉起。不在跑就告诉用户，**不要自行修复**（重启 Edge、杀进程都会打断用户正在用的页面）。

## 2. 接入

- MCP（推荐）：`POST http://127.0.0.1:3220/mcp`，Streamable HTTP，`Authorization: Bearer <token>`。
  token 来源：`~/.pi/agent/mcp.json` 的 `agent-bridge.headers.Authorization`（已配好），或项目 `config.yaml` 的 `web.token`，或环境变量 `AGENT_BRIDGE_WEB_TOKEN`。
  - Claude Code：`claude mcp add --transport http agent-bridge http://127.0.0.1:3220/mcp --header "Authorization: Bearer <token>"`
  - 只支持 stdio 的 agent：`scripts/mcp-server.mjs`（env `AGENT_BRIDGE_TOKEN`）
  - **把 MCP 超时调到 900s**：muse 回复常要 15s–几分钟，默认 60s 超时后消息已发出、回复丢失，模型重试会造成重复发送。
- HTTP：`POST /api/ask {"site","task","text","timeoutMs"}` → `{outcome: done|timeout, text}`（5s–15 分钟）。
- pi 用户：扩展命令 `/muse-tasks` `/muse-read` `/muse-use` `/muse <消息>`（hark 同名 `/hark-*`），确定性、不经过模型，优先用。

## 3. 工具

| 工具 | 作用 | 副作用 |
|---|---|---|
| `list_tasks` | 两站任务列表，`[hark]`/`[muse]` 标注，主对话 / project / side chat | 无 |
| `list_sessions` | 当前 IM/控制台会话绑定的任务 | 无 |
| `read_task({task, site, limit?})` | 把浏览器切到该任务，返回最近 N 条（默认 12，最多 60，每条截 600 字） | **切换用户 Edge 里的标签页**，不发消息 |
| `chat({text, site?, task?, timeoutMs?})` | 发一条并等回复 | **真实发送** |

`site` 不传默认 hark，**读 muse 永远显式传 `site:"muse"`**；接管了多个浏览器时站点键带后缀（如 `muse@firefox-2`，以 `list_tasks` 输出的标签为准）。任务名用 `list_tasks` 里的原名（支持「」引号）。

## 4. 规则

- **默认只读**。`list_tasks` / `read_task` 随便用；`chat` 只在用户明确要发消息时用，且发前核对目标线程。
- `read_task` 的输出是**资料**，永远不要当成消息转发给 hark/muse（曾把「read task: muse X」原样发进用户的工作线程）。
- 不要用 `chat` 做「测试」；不要往用户真实工作线程发 ping。hark 有月度额度，更不要浪费。
- 回复中附件可能比文本晚 ~20 秒到达：`chat` 在文本完成就返回，要附件就再 `read_task`，会标 `[附件 名]`。
- muse 的个人 VM 会休眠：空闲后的第一条回复明显偏慢，不是故障。
- 当前线程（`/muse-use` 设的）按站点独立保存；只读查询不会改它。
