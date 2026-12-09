# Dsh-Cliboard

English | [中文](README.zh.md)

Dsh-Cliboard is a self-hosted web dashboard for monitoring Codex, OpenCode, AGY, and Claude Code. It uses [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) to show recorded CLI sessions from the current account and saved SSH hosts in one place.

## CLI sessions

- See active sessions first, with a red activity indicator when work or approval is detected.
- Open a session to see the latest five turns as Markdown, including tables and code blocks. Expand the technical trace to inspect recorded tool calls and results.
- Pin multiple sessions to keep their transcripts visible and auto-refreshing. The layout switches between one and two columns as space permits. Pinning is available on `main` after the v0.1.1 release.

The dashboard reads existing CLI records. Some AGY versions store transcripts in a private format and expose session metadata only.

## Deploy

Use Docker Engine and Compose on a Linux x86-64 server. Download the deployment archive from [GitHub Releases](https://github.com/LimFang/Dsh-Cliboard/releases), then follow the [deployment guide](https://github.com/LimFang/Dsh-Cliboard/blob/main/deploy/research/README.md) to configure and start it. The archive pins the tested Web and state images by digest.

Connect over SSH forwarding and open the DSH login URL with the forwarded port. Under **CLI sessions**, select **Add SSH host** to monitor another account. Remote inspection uses an SSH password or key and requires Python 3 on the remote host.

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
