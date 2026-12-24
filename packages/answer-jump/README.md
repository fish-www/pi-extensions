# answer-jump

在 Pi 全屏 transcript 的不同锚点之间跳转。锚点包括每条用户提问和每条包含正式文本的回答；
思考块、工具调用和工具结果不作为锚点。

## 安装

在仓库根目录运行：

```sh
pi install "$PWD/packages/answer-jump"
```

重启 Pi 或执行 `/reload`。

## 使用

| 操作 | 效果 |
| --- | --- |
| `ctrl+shift+k` | 跳到上一个锚点 |
| `ctrl+shift+j` | 跳到下一个锚点 |
| `/answer-jump` | 按时间顺序打开锚点列表，默认选中最新一条，选择后跳转 |
| `/answer-jump prev` | 跳到上一个锚点（终端拦截快捷键时使用） |
| `/answer-jump next` | 跳到下一个锚点 |

向上/向下导航会在首尾循环：在最新锚点继续向下跳到第一条，在第一条继续向上跳到最新一条。
锚点列表按从旧到新的时间顺序排列，默认定位到最后一条（最新），列表内上下移动同样循环。

跳转后锚点首行上方保留约 1/3 屏上下文；跳转会停止 follow-tail，新输出不会把视口拉回底部。
按 `ctrl+end` 回到底部并恢复跟随。

## 识别规则

- 用户消息：有 `rebuild`、`setOutputPad` 且 `text` 为字符串的组件。
- 回答：有 `updateContent` 且 `lastMessage.role === "assistant"`，并且包含非空 `text` 块的组件；
  只思考或只调用工具的消息会被跳过。
- 计算回答文本首行时跳过前面的 spacer 和思考块。
- 默认只读取全屏 transcript；普通模式由终端管理滚动，无法跳转。

## 限制

- Pi 没有公开的 transcript 滚动 API；扩展通过零高度 widget 拿到 TUI 实例，读取 `ScrollView`
  和组件树内部结构。Pi 升级后如果内部结构变化，扩展会提示找不到 transcript，而不会抛错。
- 同一回答消息内部有多个文本块时，只在该消息第一个非空文本块处建立锚点，不按文本块细分。
- 不做自动跳转；只在快捷键或命令触发时滚动。

## 测试

在仓库根目录运行：

```sh
pnpm typecheck
pnpm check
pnpm test
```

测试使用假的 transcript 组件树，不启动 Pi。
