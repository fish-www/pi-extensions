# idea-links

Linux 下用 `pi -e ./packages/idea-links/index.ts` 临时加载。Pi 全屏界面中的本机文件链接按以下规则打开：

| 链接 | 文件属于已打开的 IDEA 项目 | 其他情况（含无法判断） |
| --- | --- | --- |
| `file:///绝对路径#L23` | `idea --line 23 /绝对路径` | `code --goto /绝对路径:23` |
| `file:///绝对路径` | `idea /绝对路径` | `/usr/bin/xdg-open` |

插件检查 JetBrains 配置目录下 `IntelliJIdea*` 的 `.lock` 和 `/proc/<pid>/exe`，
再按 `options/recentProjects.xml` 中标记 `opened="true"` 的项目目录匹配文件。
项目刚打开或关闭时，磁盘记录可能滞后。IDEA 使用 Toolbox 启动器
`~/.local/share/JetBrains/Toolbox/scripts/idea`，VS Code 使用 `PATH` 中的 `code`。
编辑器启动失败时返回非零状态，不再打开其他应用。

仅处理现有本机普通文件。行号必须是正整数，文件名中的 `#` 和 `%` 应分别编码为 `%23` 和 `%25`。
目录、无效行号及其他目标原样交给 `/usr/bin/xdg-open`。

插件只在 Linux 会话期间前置 Pi 进程的 `PATH`，子进程也会继承；不修改外部 shell 配置。终端自身处理的链接不会经过此插件。

测试：`node --test packages/idea-links/idea-links.test.mjs`（使用模拟启动器，不打开 GUI）。
