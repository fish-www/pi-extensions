# notify-sound

在仓库根目录运行 `pi install "$PWD/packages/notify-sound"`，重启 Pi。系统需提供 PipeWire 的 `pw-play`。

仅在主会话的 TUI 中立即播放提示音，不判断窗口焦点。以下情况各响一次：

- Pi 停下来等待下一次输入（包括最终报错，不包括主动中止）。
- `@juicesharp/rpiv-ask-user-question` 打开提问。RPIV 自带的终端响铃（BEL）可能叠音。
- `@gotgenes/pi-permission-system` 弹出人工审批界面。自动决定不响。

## 全局配置

在启动 Pi 的 shell 配置中设置 `PI_NOTIFY_SOUND`，重新打开终端并启动 Pi 生效。

```sh
# 自定义音频文件（绝对路径）
export PI_NOTIFY_SOUND="/home/me/sounds/notify.oga"
# 或关闭本扩展的提示音
export PI_NOTIFY_SOUND=off
```

未设置时使用 `/usr/share/sounds/freedesktop/stereo/complete.oga`。不执行变量中的命令。路径无效或播放失败时保持静音，不打断交互。
