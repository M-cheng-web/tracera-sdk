import { app, BrowserWindow } from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));

function rendererUrl() {
  const raw = process.env.TRACERA_ELECTRON_RENDERER_URL ?? "http://127.0.0.1:7308";
  const parsed = new URL(raw);
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if ((parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) || parsed.username || parsed.password) {
    throw new Error("TRACERA_ELECTRON_RENDERER_URL_INVALID");
  }
  return parsed;
}

function createWindow() {
  const allowed = rendererUrl();
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    show: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(directory, "preload.cjs"),
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== allowed.origin) event.preventDefault();
  });
  void window.loadURL(allowed.toString());
  return window;
}

void app.whenReady().then(() => createWindow());
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on("window-all-closed", () => app.quit());
