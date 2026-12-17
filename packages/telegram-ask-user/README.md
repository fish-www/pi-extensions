# telegram-ask-user

把 Pi 终端里的 RPIV Ask User 选择题同步到当前 Telegram 实例。手机和终端都可回答，RPIV 接受先完成的答案。只监听问卷事件，不桥接权限请求。

## 安装

1. 使用 Pi ≥1.0（验证版本 1.10.0），在个人 Pi 中通过 npm 来源安装并启用 `@juicesharp/rpiv-ask-user-question@2.16.0` 和 `@llblab/pi-telegram@0.66.0`。按后者说明配置现有实例。
2. 确认没有同名扩展已自动加载；已有副本时不要重复安装。从仓库根目录运行 `pi install "$PWD/packages/telegram-ask-user"`，重启 Pi。

Pi 直接加载 `index.ts`。运行时从 `getAgentDir()/npm` 解析公开的 `@llblab/pi-telegram/delivery`，不使用工作区的开发副本，不新建机器人。只有项目级或 Git 来源的 Telegram 安装不在此查找范围内。

## 限制与测试

- 仅 TUI，支持 1–4 题、每题 2–4 个选项，单选或多选；多选需确认。手机明确取消会取消整份问卷。
- 正常题目和选项说明会发到 Telegram。含预览或单题格式化后超过 4000 字符时，只发回电脑作答的提示。
- 手机端整份问卷限时 15 分钟。超时、未连接、切换目标或选择回电脑时不提交答案，仍可在终端回答。
- 在仓库根运行 `pnpm install --ignore-scripts`、`pnpm typecheck`、`pnpm check`、`pnpm test`。9 项测试模拟事件和投递，不访问 Telegram，不验证真实收发。
