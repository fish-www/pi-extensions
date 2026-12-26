# Pi 本地扩展

`packages/` 下每个目录是独立的 Pi 包。Pi 直接加载 TypeScript，无需构建。

- [compaction](packages/compaction/)：为自动压缩和 `/compact` 指定模型或补充提示。
- [notify-sound](packages/notify-sound/)：Pi 结束响应、提问或等待权限审批时播放本地提示音。
- [telegram-ask-user](packages/telegram-ask-user/)：在 Telegram 回答 Pi 终端的选择题。
- [qwen-usage](packages/qwen-usage/)：查询并显示 Qwen Token Plan 个人计划额度。
- [answer-jump](packages/answer-jump/)：在用户提问和正式回答锚点之间跳转。

使用 Node.js 26 和 pnpm 12，在仓库根目录运行：

```sh
pnpm install --ignore-scripts
pnpm typecheck
pnpm check
pnpm test
```

安装开发依赖不会启用扩展。按各包 README 准备宿主依赖，并把需要使用的包声明到
`~/.pi/agent/settings.json` 的 `packages` 列表。`chezmoi apply` 已包含该声明；手动配置时从仓库根目录运行：

```sh
pi install "$PWD/packages/compaction"
pi install "$PWD/packages/notify-sound"
pi install "$PWD/packages/telegram-ask-user"
pi install "$PWD/packages/qwen-usage"
pi install "$PWD/packages/answer-jump"
```

本地路径包不会被 Pi 安装或修改，依赖树由各包维护。声明存在时重启 Pi 即加载，无需再次安装。
不要再从 `~/.pi/agent/extensions/` 等自动发现目录加载同一扩展。离线测试不验证实际外部服务。
