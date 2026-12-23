/** `[command, arguments]` for child_process; pnpm is a .cmd shim on Windows. */
export function pnpm(...args) {
  return process.platform === "win32"
    ? ["cmd.exe", ["/d", "/s", "/c", "pnpm", ...args]]
    : ["pnpm", args];
}
