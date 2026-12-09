# Dsh-Cliboard

[English](README.md) | 中文

Dsh-Cliboard 是一个可自部署的网页仪表盘，用于监看 Codex、OpenCode、AGY 和 Claude Code。它基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，集中展示当前账户和已保存 SSH 主机上的会话记录。

<a id="cli-sessions"></a>
## CLI 会话

- 活跃会话排在前面。检测到正在执行或审批时，会话旁显示红色活动指示。
- 打开会话后，默认以 Markdown 显示最近五轮对话，支持表格和代码块。展开技术记录可查看已保存的工具调用和结果。
- 同时钉选多个会话，让记录持续显示并自动刷新。布局随可用宽度切换为单列或双列。钉选功能在 v0.1.1 发布后的 `main` 分支中可用。

仪表盘读取 CLI 已保存的记录。部分 AGY 版本使用私有格式保存对话，只能显示会话元数据。

<a id="deploy"></a>
## 部署

准备一台安装了 Docker Engine 和 Compose 的 Linux x86-64 服务器。从 [GitHub 发布页](https://github.com/LimFang/Dsh-Cliboard/releases)下载部署包，按[部署指南](https://github.com/LimFang/Dsh-Cliboard/blob/main/deploy/research/README.md)配置并启动。部署包用镜像摘要固定通过测试的 Web 和状态服务镜像。

建立 SSH 转发后，通过转发端口打开 DSH 登录地址。进入 **CLI 会话**，选择**添加 SSH 主机**即可监看其他账户。远程采集支持 SSH 密码或密钥，远程主机需要 Python 3。

<a id="license"></a>
## 许可证

[MIT](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
