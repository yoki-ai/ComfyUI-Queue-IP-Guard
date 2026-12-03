# ComfyUI-Queue-IP-Guard

只允许白名单 IP 取消正在执行的任务，或删除 / 清空任务队列。查询队列不受影响。

## 安装

将本目录放在 `custom_nodes/ComfyUI-Queue-IP-Guard/`，重启一次 ComfyUI。中间件在启动时挂载；之后修改 `config.json` 会在下一次受保护请求时生效，无需再重启。

## 配置

`config.json`：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `allowed_ips` | `["127.0.0.1", "::1"]` | 允许执行受保护操作的客户端 IP，字符串精确匹配 |
| `block_interrupt` | `true` | 拦截取消正在执行的任务 |
| `block_queue_delete` | `true` | 拦截删除或清空等待队列 |
| `block_prompt_submit` | `false` | 开启后禁止非白名单 IP 提交新任务（也可由白名单用户在前端“任务历史”面板中通过「锁定提交」开关实时切换） |
| `deny_message` | `您不能取消任务` | 拦截取消/清空队列时前端弹出的提示文字 |
| `prompt_deny_message` | `当前无法提交新的任务` | 拦截提交新任务时前端弹出的提示文字 |

对应请求：

- `block_interrupt`：`POST /interrupt`、`POST /api/interrupt`，以及会打断正在执行任务的 `POST /api/jobs/{job_id}/cancel`、`POST /api/jobs/cancel`
- `block_queue_delete`：请求体含 `clear` 或 `delete` 的 `POST /queue`、`POST /api/queue`，以及会删掉等待任务的上述两个 jobs 接口
- `block_prompt_submit`：`POST /prompt`、`POST /api/prompt`

## 任务提交限制开关（白名单专属）

- 白名单 IP 打开 **「任务历史」** 面板时，会在 **「全部」「已完成」** 所在行看到 **「锁定提交」** 开关；非白名单用户不可见。
- 点击开关会调用 `POST /api/queue_ip_guard/prompt_lock` 持久化到 `config.json`（`block_prompt_submit`），并通过 WebSocket 实时同步到其他已打开的白名单页面。
- 非白名单用户即使直接请求 `POST /api/queue_ip_guard/prompt_lock` 也会被返回 HTTP 403 并记入 `blocked.log`。

### 当前本地版本适配

适配环境：ComfyUI **0.7.0**，`comfyui-frontend-package` **1.35.9**；新功能基于上游提交 `30cf44b`。

- 此版本通过顶部操作栏的历史图标展开任务队列浮层，开关挂载在浮层的「全部 / 已完成」筛选行；保留上游 `job-history-sidebar` 的挂载逻辑。
- 保留任务取消、队列删除/清空拦截、原有白名单和自定义拒绝提示。新增配置默认关闭提交限制，不影响原有提交行为。
- WebSocket 重连后重新读取后端状态，补齐断线期间的开关变更；没有白名单权限时不显示开关。
- 所有适配均位于本插件目录，无需修改 ComfyUI 源码或已安装的前端文件。更新后重启 ComfyUI，并在浏览器强制刷新一次。

验证：`python -m unittest discover -s tests -v`。前端 DOM 回归测试为 `node --test tests/test_queue_ip_guard_frontend.cjs`，需在测试环境提供 `jsdom@26`（可通过 `NODE_PATH` 指向临时依赖目录，无需安装到插件中）。

`POST /api/interrupt` 与 `POST /interrupt` 使用同一套规则，`POST /api/queue` 与 `POST /queue` 使用同一套规则，`POST /api/prompt` 与 `POST /prompt` 使用同一套规则。

`GET /queue`，以及不含 `clear` / `delete` 的 `POST /queue` 和 `POST /api/queue` 会原样放行。已经结束、不在队列里的任务，取消请求也会放行。`block_prompt_submit` 为 `false` 时，`POST /prompt` 也会原样放行。

## 客户端 IP

优先取请求头 `X-Forwarded-For` 的第一段，否则使用连接对端 `request.remote`。

经 Nginx 等反代访问时，请由代理**覆盖**该头，不要沿用客户端自己传来的值，否则调用方可以伪造白名单 IP：

```nginx
proxy_set_header X-Forwarded-For $remote_addr;
```

## 拒绝时

终端会打印带来源 IP 的警告。前端取消或清理队列被拒绝时，只弹出 `deny_message` 的内容，不会再弹出「已确认：待处理任务已删除」。同时返回 HTTP 403：

```json
{"error": "<deny_message>", "code": "queue_ip_guard"}
```

每次拦截成功会追加一行到插件目录下的 `blocked.log`，包含时间、判定 IP、连接对端、`X-Forwarded-For`、请求方法和路径。该文件由运行时生成，已写入 `.gitignore`。
