# Tracera Agent

`tracera-agent` 是 Tracera 主机监控域的公开采集端。每个安装实例代表一台主机，固定尝试采集该系统所有受支持的主机、硬件、服务与容器事实，并只向 Tracera 建立出站连接。

> 当前 Agent 尚未正式发布。本文档描述已经进入源码、测试与候选打包的正式接入合同；客户可下载的稳定归档和版本号必须以同版本 `tracera-release` 的正式 Suite Release 为准。开发候选制品不能冒充正式交付。

采集思路参考 Beszel `v0.19.0`（commit `180f21879e0eb1d2ac1421049027c97d6223bc39`）；来源、源码树哈希和许可见 `SOURCE-MANIFEST.json`、`LICENSE` 与 `NOTICE`。协议、安全、身份和数据边界由 Tracera 独立维护。

## 接入边界

1. 必须先在 Tracera Admin 的“主机管理”创建主机。
2. Admin 为该主机提供固定的 `serverUrl + accessKey`。
3. 正式发布后，从同版本 `tracera-release` 的公开 Release 取得目标平台 ZIP，并在目标主机执行安装。
4. Agent 向 `/api/server-agent/bootstrap` 换取内部连接配置，首次连接时由 Tracera 绑定本机持久 fingerprint。
5. 未创建、正在删除、已经删除、Access Key 错误或 fingerprint 不匹配的主机都不能上报。

`systemId` 是内部对象身份，不是用户配置，也不能单独认证。Access Key 只属于一台主机，不要复制到其他机器。Admin 不托管或代理下载 Agent；本文档和同版本 `tracera-release` 制品是安装权威。

Agent 固定尝试 CPU、内存、磁盘、网络、温度、电池、GPU、SMART、systemd 和容器能力，不提供能力开关。缺少硬件、工具、运行时或权限时，对应能力为“未报告”，不伪造成 `0`，也不阻断其他采集。

## 选择平台与能力前置条件

| 目标 | 当前证据 | 主要边界 |
| --- | --- | --- |
| Linux amd64 / arm64 | 安装器、systemd 生命周期、测试与候选打包 | 额外硬件、Docker Socket、物理磁盘和厂商工具仍需目标主机授权 |
| macOS Apple Silicon | 当前用户 LaunchAgent 生命周期、测试与候选打包 | 不使用 sudo；部分物理磁盘事实和传感器可能不由系统公开 |
| Windows amd64 | 代码、交叉编译、打包和协议检查 | 真实 Windows 安装、开机启动和硬件能力仍待人工验收 |

| 能力 | Agent 的客观输入 | 无法取得时 |
| --- | --- | --- |
| CPU、内存、磁盘、网络 | 操作系统基础统计 | 主链路失败时由平台反映离线或没有采样 |
| 温度、风扇、电池 | 操作系统公开的传感器和实际硬件 | 对应序列未报告 |
| 容器 | 可访问的 Docker Engine Socket 或 Windows 命名管道 | 容器能力未报告，基础主机采集继续 |
| SMART | `smartctl`、设备支持和物理磁盘读取权限 | SMART 未报告，不推断健康或故障 |
| 系统服务 | 当前只读取 Linux systemd 单元状态 | macOS launchd 与 Windows Service 当前未报告 |
| GPU | Linux 厂商工具/sysfs；macOS `macmon` 或 `powermetrics`；Windows 随整体预览 | GPU 未报告，不用 0 伪装设备存在 |

页面中的“未报告”只表示最近采样没有该类事实。先确认主机基础采样是否在线，再按本表检查目标系统、硬件、工具和权限；不要通过删除 fingerprint 或复制 Access Key 绕过身份边界。

## 发布产物

在 `tracera-sdk` 根目录构建多平台 Agent 制品后，在 `tracera` 主仓运行 `pnpm agent:dist` 校验并同步 Linux amd64、Linux arm64、macOS Apple Silicon、Windows amd64 归档、哈希清单与依赖许可至本地 `dist-agent/`。Candidate 如实记录 revision 与 dirty 状态；Official 只接受同一个干净 Git revision 构建的制品。

Windows amd64 已完成代码、交叉编译、打包和协议检查；真实 Windows 安装、开机启动及硬件能力仍需在 Windows 主机人工验收。

## Linux systemd

下载目标平台交付 ZIP 并解压出 `.tar.gz` 归档后，在同一目录解压、进入解压目录，通过 `stdin`（或权限为 `0600` 的 `--access-key-file`）传入密钥执行安装（严禁命令行参数直接传密钥）：

```bash
tar -xzf tracera-agent-1.0.0-linux-amd64.tar.gz
cd tracera-agent-1.0.0-linux-amd64
printf '%s\n' 'hk_...' | sudo ./install.sh ../tracera-agent-1.0.0-linux-amd64.tar.gz \
  --server-url https://tracera.example.com \
  --access-key-stdin
sudo ./verify.sh
```

> 如仅在内网 HTTP/WS 环境部署，可追加 `--allow-insecure-http`；使用私有 CA 或代理可传入 `--ca-cert <绝对路径>`、`--proxy-url <url>`。

arm64 主机使用对应归档。安装器校验清单、平台、架构与版本，创建无登录用户。内部配置保存在 `/etc/tracera-agent/profile.json`（`0600`），fingerprint 保存在 `/var/lib/tracera-agent/fingerprint`。

升级无需重填 `serverUrl` 或 `accessKey`：下载新版本归档后直接运行 `sudo ./install.sh ../tracera-agent-<ver>-linux-amd64.tar.gz`，安装器会自动复用既有 `/etc/tracera-agent/profile.json` 与身份、原子替换制品并重启；安装器启动服务后会等待数秒确认仍在运行，启动失败时自动恢复已有安装。复用既有配置时不接受 `--ca-cert`、`--proxy-url` 与 `--allow-insecure-http`；要更改它们，请连同 `--server-url` 与密钥重新提供。不提供自动升级或远程升级。

```bash
sudo ./uninstall.sh          # 保留本地身份
sudo ./uninstall.sh --purge  # 删除本地配置与 fingerprint
```

systemd 用户默认没有 Docker socket、物理磁盘或 GPU 的额外权限。容器、SMART、systemd 和 GPU 能力需要客户按操作系统规范授权。

> **⚠️ 安全警示（Linux 容器监控两档权限边界）**：
> - **档位 A（推荐默认 · 最小只读权限）**：保持 `tracera-agent` 系统用户不加入 `docker` 组。Agent 仅采集宿主机 CPU、内存、磁盘、网络与系统指标，不具备容器操作或宿主机提权面。
> - **档位 B（开启容器指标、实时日志与 OOM 遗言 · 高权限确认）**：若需启用 Docker 容器监控与崩前日志采集，将 `tracera-agent` 加入 `docker` 组（赋予 `/var/run/docker.sock` 访问权）。请注意：**在 Linux 上访问 Docker Daemon Socket 实质等效于宿主机 `root` 权限**（尽管 `tracera-agent` 源码公开且只执行只读容器查询与日志读取）。生产高安全主机如需最小权限隔离，请先在客户侧前置只读 Docker Socket Proxy（如 `tecnativa/docker-socket-proxy`，仅开放 `CONTAINERS=1`、`EVENTS=1`、`INFO=1`、`PING=1` 并禁写接口）再通过 `DOCKER_HOST` 指向该代理，切勿在未评估权限边界前直接对核心跳板机/数据库宿主机开放 `docker` 组。

## macOS Apple Silicon

以当前登录用户解压交付 ZIP 与 `.tar.gz` 后运行（不使用 sudo，密钥经 `--access-key-stdin` 或 `0600` `--access-key-file` 传入）：

```bash
tar -xzf tracera-agent-1.0.0-darwin-arm64.tar.gz
cd tracera-agent-1.0.0-darwin-arm64
printf '%s\n' 'hk_...' | ./install.sh ../tracera-agent-1.0.0-darwin-arm64.tar.gz \
  --server-url https://tracera.example.com \
  --access-key-stdin
"$HOME/Library/Application Support/tracera-agent/lifecycle.sh" verify
```

默认安装根为 `$HOME/Library/Application Support/tracera-agent`。提供 `start`、`stop`、`restart`、`status`、`logs`、`verify` 和 `uninstall [--purge]`。升级时直接执行新发布包的 `./install.sh ../tracera-agent-<ver>-darwin-arm64.tar.gz`，自动复用既有 `profile.json` 免重输密钥。

## Windows amd64

在管理员 PowerShell 中解压交付 ZIP 与 `.tar.gz` 后运行（密钥保存为仅管理员可读的文件，经 `-AccessKeyFile` 传入，安装后删除该文件；可选 `-AllowInsecureHttp`、`-CaCert`、`-ProxyUrl`）。`-AccessKeyStdin` 读取的是进程标准输入，只适用于 `powershell.exe -File .\install.ps1 … -AccessKeyStdin` 这类重定向调用，不能在当前会话中用管道传入：

```powershell
tar.exe -xzf .\tracera-agent-1.0.0-windows-amd64.tar.gz
Set-Location .\tracera-agent-1.0.0-windows-amd64
.\install.ps1 -ServerUrl "https://tracera.example.com" -AccessKeyFile "C:\secure\tracera-agent.key"
.\verify.ps1
```

默认安装根为 `$env:ProgramData\Tracera\Agent`，通过计划任务常驻，配置和 fingerprint 的 ACL 只允许 `SYSTEM` 与本机管理员，其余安装文件对普通用户只读。安装目录若已存在且所有者不是 `SYSTEM` 或管理员组，安装会拒绝继续。升级时进入新发布目录直接执行 `.\install.ps1`（自动复用既有 `config\profile.json` 免重输密钥）；普通卸载保留身份，`-Purge` 永久删除本地身份。

基础 CPU、内存、磁盘和网络不依赖额外工具；容器自动尝试 Docker Desktop 标准命名管道，SMART 使用客户明确安装的 smartmontools。安装器不会联网安装第三方工具。

## 卸载与删除

卸载 Agent 与在 Admin 删除主机是两个独立操作：

- 卸载只停止本机采集；Admin 中的主机、历史和 100 台配额占用仍保留。
- 删除主机会立即拒绝该 Access Key 和现有连接，并异步清理历史；它不会远程卸载目标主机上的 Agent。
- 完整移除时应同时卸载 Agent 并删除 Admin 主机。
- 主机已被删除但 Agent 仍在运行时，认证会得到永久拒绝；Agent 记录明确错误并停止持续重连。

## 运行与排查

```bash
tracera-agent --version
tracera-agent profile validate /path/to/profile.json
tracera-agent fingerprint view
tracera-agent health
```

内部 profile 由安装器生成并以私有权限保存，不是用户配置面。`health` 仅表示最近收到过通过 Hub 身份校验的流量；它不等价于服务端 readiness 或历史已经写入 ClickHouse。

生产连接默认要求 HTTPS/WSS（支持 `--ca-cert` 私有 CA）；仅回环地址或在私网显式传入 `--allow-insecure-http` / `-AllowInsecureHttp`（持久化写入 `0600` `profile.json`）时允许 HTTP/WS。每次连接都使用一次性随机挑战验证 Hub 固定公钥，失败重连采用带抖动的有界指数退避，明确的 Access Key 拒绝会停止重试。单次请求的参数不合法只返回该请求的失败，不会断开连接。Agent 对协议帧、CBOR 结构、并发详情命令和日志结果设置硬上限，避免服务端异常请求占满主机资源。

- Access Key 被拒绝：确认主机仍存在；如已删除或 Key 泄露，请在 Admin 新建主机并重新安装。
- fingerprint mismatch：不要删除 fingerprint 绕过绑定；确认没有把同一个 Access Key 用到另一台机器。
- 容器、SMART、systemd 或 GPU 为空：在目标宿主机检查运行时、工具、硬件和权限。
- 容器日志在离开主机前脱敏常见凭据（请求头、Cookie、连接串密码、令牌、私钥等），这是兜底措施，业务仍不应把凭据写入日志。检索从最新日志开始向前扩大范围；结果标记为截断时，表示有内容被裁剪或未扫描完整个日志。
- 连接异常：检查 systemd journal、macOS 安装目录日志或 Windows Agent 日志。

验收需同时验证 Agent 连接、稳定 fingerprint、当前投影、ClickHouse 历史、断线重连、旧 generation fencing、告警以及 Admin 页面。交叉编译或 mock 不能替代真实主机验收。
