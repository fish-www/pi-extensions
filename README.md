# Pi 本地扩展

`packages/` 下每个目录是独立的 Pi 包。Pi 直接加载 TypeScript，无需构建。

- [compaction](packages/compaction/)：为自动压缩和 `/compact` 指定模型或补充提示。
- [telegram-ask-user](packages/telegram-ask-user/)：在 Telegram 回答 Pi 终端的选择题。

使用 Node.js 26 和 pnpm 12，在仓库根目录运行：

```sh
pnpm install --ignore-scripts
pnpm typecheck
pnpm check
pnpm test
```

安装开发依赖不会启用扩展。按各包 README 准备宿主依赖，再用 `pi install /绝对路径/包目录` 安装。不要同时从工作区和 Pi 自动发现目录加载同一扩展。离线测试不验证实际外部服务。
