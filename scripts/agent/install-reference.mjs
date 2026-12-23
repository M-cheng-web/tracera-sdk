const SERVER_URL = "https://tracera.example.com";

/**
 * Commands shown in the offline Agent guide. `lifecycle-scripts.test.mjs`
 * checks every script and option against the files that the archive ships.
 */
export function agentInstallCommands(target, artifactFile) {
  const directory = artifactFile.replace(/\.tar\.gz$/u, "");
  if (target.startsWith("windows-")) {
    return [
      "```powershell",
      "# 在管理员 PowerShell 中执行；交付 ZIP 解压后得到以下归档",
      `tar.exe -xzf .\\${artifactFile}`,
      `Set-Location .\\${directory}`,
      "# 首次安装：把接入密钥保存为仅管理员可读的文件，严禁写在命令行参数中",
      ".\\install.ps1 `",
      `  -ServerUrl "${SERVER_URL}" \``,
      '  -AccessKeyFile "C:\\secure\\tracera-agent.key"',
      "# 自部署于私网/回环且只能使用明文 HTTP：追加 -AllowInsecureHttp",
      '# 企业私有 CA：追加 -CaCert "C:\\ProgramData\\tracera-agent\\ca.pem"',
      '# 显式代理：追加 -ProxyUrl "http://10.0.0.2:3128"',
      "# 安装完成后删除密钥文件，并确认连接",
      ".\\verify.ps1",
      "# 升级：解压新归档并进入其目录，不带参数执行（自动复用已有配置与身份）",
      ".\\install.ps1",
      "# 状态与卸载（普通卸载保留身份，追加 -Purge 才永久删除）",
      ".\\status.ps1",
      ".\\uninstall.ps1",
      "```",
    ].join("\n");
  }
  const darwin = target.startsWith("darwin-");
  const sudo = darwin ? "" : "sudo ";
  const lifecycle = '"$HOME/Library/Application Support/tracera-agent/lifecycle.sh"';
  return [
    "```bash",
    darwin
      ? "# 以当前登录用户执行，不使用 sudo；交付 ZIP 解压后得到以下归档"
      : "# 交付 ZIP 解压后得到以下归档",
    `tar -xzf ${artifactFile}`,
    `cd ${directory}`,
    "# 首次安装：接入密钥只能通过 stdin 或 0600 文件传入，严禁写在命令行参数中",
    `printf '%s\\n' "$TRACERA_ENROLLMENT_KEY" | ${sudo}./install.sh ../${artifactFile} \\`,
    `  --server-url ${SERVER_URL} \\`,
    "  --access-key-stdin",
    "# 或使用 0600 文件：以 --access-key-file <文件> 代替 --access-key-stdin",
    "# 私有 CA / 显式代理 / 私网明文例外（按需追加）：",
    "#   --ca-cert /etc/tracera-agent/ca.pem",
    "#   --proxy-url http://10.0.0.2:3128",
    "#   --allow-insecure-http   # 仅限私网/回环地址",
    "# 升级：解压新归档并进入其目录，只传归档路径（自动复用已有配置与身份）",
    `${sudo}./install.sh ../${artifactFile}`,
    "# 确认连接，以及卸载（普通卸载保留身份，追加 --purge 才永久删除）",
    ...(darwin
      ? [`${lifecycle} verify`, `${lifecycle} status`, `${lifecycle} uninstall`]
      : ["sudo ./verify.sh", "sudo ./uninstall.sh"]),
    "```",
  ].join("\n");
}
