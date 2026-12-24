# qwen-usage

在 Pi 中查询并显示 Qwen Token Plan 个人计划额度。参考 `pi-usage` 的用法：用命令查看报告，
在终端 footer 常驻紧凑状态，额度查询结果带缓存和重置倒计时。

## 功能

- `/qwen-usage`：显示当前 provider 的详细额度报告，每个窗口带进度条、剩余百分比和重置倒计时。
- `/qwen-usage refresh`：跳过缓存立即重新查询。
- 状态栏：当前模型属于 `qwen-token-plan*` 时，按 `pi-usage` 风格显示
  `qwen plan 100% ↻ 30d15h`；状态 key 排在常见扩展之后，因此显示在其他扩展状态右侧。
- 额度成功时缓存 5 分钟，失败时 10 秒后重试；每 60 秒刷新一次倒计时。
- 支持国内和国际 provider：`*-cn` 使用 `cn-beijing` / `domestic` 网关，其余使用
  `ap-southeast-1` / `international` 网关。

## 安装

在仓库根目录运行：

```sh
pi install "$PWD/packages/qwen-usage"
```

重启 Pi 后生效。Pi 直接加载 TypeScript，无需构建。

## 凭据配置

额度来自百炼控制台接口，`sk-sp-...` 推理 key 只能调用模型，不能查询额度。需要以下任一凭据：

### 方式一：百炼控制台登录（推荐）

```sh
bl auth login --config token-plan --console
```

扩展会读取 `~/.bailian/config.json` 当前 profile 的 `access_token`。`bl auth login --api-key`
只保存模型调用 key，不算控制台登录；可用下面的命令确认：

```sh
bl auth status --config token-plan
```

输出中的 `Console gateway` 必须不是 `not configured`。

### 方式二：AK/SK

扩展会按以下顺序查找 AK/SK：

1. 环境变量 `BAILIAN_ACCESS_KEY_ID`、`BAILIAN_ACCESS_KEY_SECRET`（可选 `BAILIAN_SECURITY_TOKEN`）。
2. `~/.bailian/config.json` 中的 `access_key_id`、`access_key_secret`（可选 `security_token`）。
3. 环境变量 `ALIBABA_CLOUD_ACCESS_KEY_ID`、`ALIBABA_CLOUD_ACCESS_KEY_SECRET`（可选
   `ALIBABA_CLOUD_SECURITY_TOKEN`）。

也可以用 `bl auth login --config token-plan --open-api` 保存 AK/SK。扩展会用 ACS3 签名换取
控制台 token；如果保存的 console token 过期会自动重新换取一次。

### 配置路径与网关

- `BAILIAN_CONFIG_DIR`：覆盖配置目录，默认 `~/.bailian`。
- `~/.bailian/config.json` 中的 `console_region`（`cn-beijing` 或 `ap-southeast-1`）和
  `console_site`（`domestic` 或 `international`）可覆盖按 provider id 推导的网关。
- `QWEN_PROVIDER`：当前模型不是 Qwen provider 时，`/qwen-usage` 查找 `auth.json` 中已配置的
  Qwen provider；也可用此变量指定。

## 状态栏与显示

状态栏使用 Pi 的 `ctx.ui.setStatus`，和 `pi-usage` 一样作为普通扩展状态显示在 footer 的状态行。
状态 key 为 `zz-qwen-usage`，按字母序排在常见扩展状态之后，所以会显示在状态行的右侧，例如：

```text
lsp ready qwen plan 100% ↻ 30d15h
```

状态文本格式：

- 有未来重置时间时省略窗口标签：`qwen plan 100% ↻ 30d15h`。
- 多个窗口用 ` · ` 连接：`qwen plan 82% ↻ 3h12m · 1w:64%`。
- 没有重置时间或重置已过期时显示窗口标签：`qwen plan 1mo:100%`。

报告示例：

```text
Qwen Token Plan · qwen-token-plan-individual-cn
  5h   ████████░░  82% remaining · resets in 3h12m
  1w   ██████░░░░  64% remaining · resets in 2d3h
```

没有返回任何 `per<N><Unit>Percentage` 窗口时，报告会提示计划可能是无限额度，而不是编造周期。

## 缓存与刷新

- 成功查询缓存 5 分钟；失败结果缓存 10 秒。
- 每 60 秒触发一次状态更新，使用缓存结果更新倒计时，缓存过期后才重新请求。
- 查询失败时，状态栏优先保留最近一次成功结果；没有成功结果时显示 `qwen ?`。
- 切换模型时强制刷新；当前模型不属于 `qwen-token-plan*` 时清空状态。
- `session_shutdown` 时清空状态并清理定时器。

## 故障排查

- 状态栏显示 `qwen ?`：运行 `/qwen-usage` 查看具体错误。
- `no console token or AK/SK`：运行 `bl auth login --config token-plan --console`，或设置 AK/SK。
- `console token expired`：重新执行控制台登录，或提供 AK/SK 让扩展自动换取。
- 报告提示没有窗口：确认订阅类型；当前实现只查询个人计划。

## 限制

- 仅查询个人 Token Plan 的 `per<N><Unit>Percentage` 窗口，不查询团队席位。
- 接口没有 token 数量统计，只返回窗口百分比和重置时间。
- 状态文本最终由 Pi 按 key 排序拼接；如果其他扩展也使用以 `zz-` 开头的 key，顺序可能变化。
- 不保存或打印凭据。

## 测试

在仓库根目录运行：

```sh
pnpm typecheck
pnpm check
pnpm test
```

测试使用 mock fetch，不访问网络。
