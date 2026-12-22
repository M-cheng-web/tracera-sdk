---
name: tracera-system-agent
description: 扫描目标主机，并在确认后使用同目录制品安装、升级、卸载或排查 Tracera 系统监控 Agent；不修改业务应用源码。
---

# Tracera System Agent

同目录 Agent 归档是本次唯一安装输入。先只读检查目标 OS/架构、服务管理器、现有 Agent 版本与身份目录、网络和代理、端口、权限、Docker socket/命名管道能力、磁盘空间及项目规则；核对制品目标与主机完全一致。没有明确目标主机或 Enrollment `serverUrl + accessKey` 时停止并询问，不能猜测。

询问用户本次是安装、升级、排障还是卸载；Agent 只按归档提供的宿主系统生命周期安装，不制造容器部署或其他第二路径。再给出文件级和命令级方案，列出将执行的命令、服务和状态目录、所需权限、网络目标、现有身份保留方式、验证步骤和失败边界。只有用户明确批准后才能产生系统变更。不要调整无关防火墙、代理、Docker、系统服务或客户业务配置，不把系统主机与任何前端应用建立业务归属。

## 安全、TLS 与凭据约束

- **默认 HTTPS/WSS**：Bootstrap 与 WebSocket 连接默认仅允许 `https://` 与 `wss://`，严禁 HTTP 3xx 重定向，且严格校验目标 Origin 一致性。
- **内网明文例外（`--allow-insecure-http`）**：仅当客户自部署于私网或本机回环网段（`127.0.0.0/8`、`::1`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`fc00::/7`、`fe80::/10`）时，才允许显式传入 `--allow-insecure-http`；该标志会持久化写入 `0600` 权限的 `profile.json`（`allowInsecureHttp: true`）并在 WebSocket 建连时携带 `X-Tracera-Allow-Insecure-Http: true`。公网地址严禁明文连接。
- **自定义 CA 与显式代理**：私有 CA 必须通过 `--ca-cert <path>` 统一注入 Bootstrap HTTP 与 WebSocket Dialer；代理仅在显式配置 `--proxy-url` 或 `TRACERA_AGENT_PROXY_URL` 时生效，绝不隐式继承环境变量 `HTTP_PROXY`/`ALL_PROXY`。远程 `https://` Docker 端点强制 TLS 校验。
- **凭据安全传递**：Enrollment Access Key 必须通过标准输入（`--access-key-stdin`）或 `0600` 权限凭据文件（`--access-key-file`）传入，禁止通过命令行参数传递（避免在 `ps` 进程列表中泄露），也禁止在日志或回复中输出明文 Key。
- **无感升级**：同机升级必须自动复用已有 `profile.json` 与本机指纹身份，无需重新输入 Enrollment Access Key；启动失败时保留原安装与可诊断证据。普通卸载保留身份目录，只有用户明确要求 purge 才删除。

严格使用归档内正式安装入口。Agent、网络或 Tracera 不可用时保持真实失败和有界退避，不能影响宿主正常服务。完成后验证服务状态、进程重启、目标连接、Admin 实际观察结果及适用的升级/卸载边界。只把真实执行过的目标平台运行结果描述为通过；交叉编译、归档存在或 Mock 不能替代 Windows、macOS 或 Linux 主机验收。
