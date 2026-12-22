import type { PageSpyControlV2 } from "@tracera/protocol";

type ReadyControl = Extract<PageSpyControlV2, { roomAddress: string }>;

export type DirectConnectUiState =
  | "idle"
  | "connecting"
  | "connected"
  | "failed"
  | "left";

type DirectConnectUiOptions = Readonly<{
  onActivate: (roomAddress: string) => void | Promise<void>;
  onLeave: () => void;
}>;

const STYLE_ID = "tracera-pagespy-direct-connect-style";
const DIALOG_ID = "tracera-pagespy-direct-connect-dialog";
const TITLE_ID = "tracera-pagespy-direct-connect-title";
const DESCRIPTION_ID = "tracera-pagespy-direct-connect-description";

function escapeHtml(input: unknown): string {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatExpiry(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "--";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(timestamp);
  } catch {
    return "--";
  }
}

function ensureStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = [
    ".tracera-direct-connect-anchor,.tracera-direct-connect-modal,.tracera-direct-connect-modal *{box-sizing:border-box}",
    '.tracera-direct-connect-anchor{position:fixed;right:max(20px,env(safe-area-inset-right));bottom:max(20px,env(safe-area-inset-bottom));z-index:2147483000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;width:52px;height:52px;margin:0;padding:0;border:1px solid rgba(255,255,255,.16);border-radius:14px;background:#334155;color:#fff;box-shadow:0 8px 24px rgba(15,23,42,.18);cursor:pointer;font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:11px;font-weight:600;line-height:1;transition:transform 120ms ease,background-color 120ms ease,box-shadow 120ms ease}',
    '.tracera-direct-connect-anchor[data-state="pending"]{background:#475569}',
    '.tracera-direct-connect-anchor[data-state="offline"]{background:#526174}',
    '.tracera-direct-connect-anchor[data-state="online"]{background:#0f766e}',
    ".tracera-direct-connect-anchor:hover{transform:translateY(-1px);box-shadow:0 10px 28px rgba(15,23,42,.22)}",
    ".tracera-direct-connect-anchor:active{transform:translateY(0)}",
    ".tracera-direct-connect-anchor:focus-visible,.tracera-direct-connect-close:focus-visible,.tracera-direct-connect-action:focus-visible{outline:3px solid rgba(37,99,235,.32);outline-offset:2px}",
    ".tracera-direct-connect-anchor__icon{width:17px;height:17px}",
    ".tracera-direct-connect-anchor__label{color:inherit;font:inherit}",
    ".tracera-direct-connect-badge{position:absolute;top:-6px;right:-6px;min-width:20px;height:20px;padding:0 5px;border:2px solid #fff;border-radius:999px;background:#1e293b;color:#fff;font-size:10px;font-weight:700;line-height:16px;text-align:center}",
    '.tracera-direct-connect-modal{position:fixed;inset:0;z-index:2147483001;display:none;align-items:center;justify-content:center;padding:max(20px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(20px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));background:rgba(15,23,42,.46);font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}',
    '.tracera-direct-connect-modal[data-open="true"]{display:flex}',
    ".tracera-direct-connect-dialog{width:min(432px,100%);max-height:min(78vh,680px);overflow:auto;margin:0;padding:20px;border:1px solid #e2e8f0;border-radius:16px;background:#fff;color:#0f172a;box-shadow:0 20px 56px rgba(15,23,42,.22);overscroll-behavior:contain}",
    ".tracera-direct-connect-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin:0 0 18px}",
    ".tracera-direct-connect-title{margin:0;color:#0f172a;font-size:18px;font-weight:650;line-height:1.4}",
    ".tracera-direct-connect-desc{margin:6px 0 0;color:#64748b;font-size:13px;font-weight:400;line-height:1.6}",
    ".tracera-direct-connect-close{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;margin:0;padding:0;border:0;border-radius:8px;background:#f1f5f9;color:#475569;cursor:pointer;font-size:20px;font-weight:400;line-height:1}",
    ".tracera-direct-connect-list{display:flex;flex-direction:column;gap:10px}",
    ".tracera-direct-connect-card{margin:0;padding:14px;border:1px solid #e2e8f0;border-radius:12px;background:#fff}",
    '.tracera-direct-connect-card[data-state="online"]{border-color:#99d5ce;background:#f7fcfb}',
    '.tracera-direct-connect-card[data-expired="true"]{background:#f8fafc;color:#64748b}',
    ".tracera-direct-connect-card__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}",
    ".tracera-direct-connect-room-name{margin:0;color:#0f172a;font-size:14px;font-weight:650;line-height:1.45;overflow-wrap:anywhere}",
    ".tracera-direct-connect-meta{margin:7px 0 0;color:#64748b;font-size:12px;font-weight:400;line-height:1.6;overflow-wrap:anywhere}",
    ".tracera-direct-connect-state{flex:0 0 auto;display:inline-flex;align-items:center;min-height:24px;padding:3px 8px;border-radius:999px;background:#f1f5f9;color:#475569;font-size:11px;font-weight:600;line-height:1.2;white-space:nowrap}",
    '.tracera-direct-connect-state[data-state="online"]{background:#dff5f1;color:#0f766e}',
    '.tracera-direct-connect-state[data-state="pending"]{background:#eef2f7;color:#334155}',
    ".tracera-direct-connect-error{margin:12px 0 0;padding:9px 10px;border:1px solid #fecaca;border-radius:8px;background:#fef2f2;color:#991b1b;font-size:12px;line-height:1.5}",
    ".tracera-direct-connect-actions{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px;margin:14px 0 0}",
    ".tracera-direct-connect-action{min-height:36px;margin:0;padding:8px 13px;border:1px solid transparent;border-radius:8px;cursor:pointer;font-family:inherit;font-size:12px;font-weight:600;line-height:1.2}",
    ".tracera-direct-connect-action:disabled{cursor:not-allowed;opacity:.58}",
    '.tracera-direct-connect-action[data-variant="primary"]{background:#1e293b;color:#fff}',
    '.tracera-direct-connect-action[data-variant="secondary"]{border-color:#cbd5e1;background:#fff;color:#334155}',
    "@media (max-width:520px){.tracera-direct-connect-anchor{right:max(14px,env(safe-area-inset-right));bottom:max(14px,env(safe-area-inset-bottom))}.tracera-direct-connect-dialog{width:100%;max-height:86vh;padding:18px}.tracera-direct-connect-card__head{flex-direction:column;gap:8px}.tracera-direct-connect-actions{flex-direction:column-reverse}.tracera-direct-connect-action{width:100%}}",
    "@media (prefers-reduced-motion:reduce){.tracera-direct-connect-anchor{transition:none}}",
  ].join("");
  document.head.appendChild(style);
}

export class DirectConnectUiController {
  private readonly bubble: HTMLButtonElement;
  private readonly badge: HTMLSpanElement;
  private readonly modal: HTMLDivElement;
  private readonly dialog: HTMLDivElement;
  private readonly list: HTMLDivElement;
  private readonly options: DirectConnectUiOptions;
  private control: ReadyControl | null = null;
  private state: DirectConnectUiState = "idle";
  private pending = false;
  private errorMessage = "";
  private previousFocus: HTMLElement | null = null;

  private readonly handleDocumentKeydown = (event: KeyboardEvent): void => {
    if (this.modal.dataset.open !== "true") return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = Array.from(
      this.dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (!focusable.length) {
      event.preventDefault();
      this.dialog.focus();
      return;
    }
    const first = focusable[0]!;
    const last = focusable.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  constructor(options: DirectConnectUiOptions) {
    this.options = options;
    ensureStyle();
    this.bubble = document.createElement("button");
    this.bubble.type = "button";
    this.bubble.className = "tracera-direct-connect-anchor";
    this.bubble.setAttribute("data-tracera-pagespy", "");
    this.bubble.setAttribute("aria-controls", DIALOG_ID);
    this.bubble.setAttribute("aria-expanded", "false");
    this.bubble.innerHTML = `<svg class="tracera-direct-connect-anchor__icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8.5 7.5h-1a4.5 4.5 0 0 0 0 9h1M15.5 7.5h1a4.5 4.5 0 0 1 0 9h-1M8 12h8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg><span class="tracera-direct-connect-anchor__label">直连</span>`;
    this.bubble.addEventListener("click", () => this.open());
    this.badge = document.createElement("span");
    this.badge.className = "tracera-direct-connect-badge";
    this.badge.setAttribute("aria-hidden", "true");
    this.bubble.appendChild(this.badge);

    this.modal = document.createElement("div");
    this.modal.className = "tracera-direct-connect-modal";
    this.modal.innerHTML = `<div class="tracera-direct-connect-dialog" id="${DIALOG_ID}" role="dialog" aria-modal="true" aria-labelledby="${TITLE_ID}" aria-describedby="${DESCRIPTION_ID}" tabindex="-1"><div class="tracera-direct-connect-head"><div><h3 class="tracera-direct-connect-title" id="${TITLE_ID}">远程直连请求</h3><p class="tracera-direct-connect-desc" id="${DESCRIPTION_ID}">管理员希望进入当前页面协助排查。只有你同意后才会建立实时调试连接。</p></div><button type="button" class="tracera-direct-connect-close" data-action="close" aria-label="关闭直连请求">×</button></div></div>`;
    this.dialog = this.modal.querySelector<HTMLDivElement>(
      ".tracera-direct-connect-dialog",
    )!;
    this.list = document.createElement("div");
    this.list.className = "tracera-direct-connect-list";
    this.dialog.appendChild(this.list);
    this.modal.addEventListener("click", (event) => {
      if (event.target === this.modal) this.close();
    });
    this.modal
      .querySelector('[data-action="close"]')
      ?.addEventListener("click", () => this.close());
    this.list.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest<HTMLButtonElement>("button[data-action]");
      if (!button || button.disabled) return;
      const action = button.dataset.action;
      if (action === "dismiss") {
        this.close();
        return;
      }
      if (action === "leave") {
        this.options.onLeave();
        this.close();
        return;
      }
      if ((action === "approve" || action === "join") && this.control) {
        void this.activate(this.control.roomAddress);
      }
    });
    document.addEventListener("keydown", this.handleDocumentKeydown);
    document.body.append(this.bubble, this.modal);
    this.update({ schemaVersion: 2, state: "idle" }, "idle");
  }

  private async activate(roomAddress: string): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    this.errorMessage = "";
    this.renderList();
    try {
      await this.options.onActivate(roomAddress);
      this.close();
    } catch {
      this.errorMessage = "暂时无法开启直连，请稍后重试。";
    } finally {
      this.pending = false;
      this.renderList();
    }
  }

  private renderList(): void {
    const control = this.control;
    if (!control) {
      this.list.innerHTML = "";
      return;
    }
    const expired = Date.parse(control.expiresAt) <= Date.now();
    const stateLabel = expired
      ? "已失效"
      : this.state === "connected"
        ? "直连中"
        : this.state === "left"
          ? "已退出"
          : this.state === "idle"
            ? "待确认"
            : "等待连接";
    const stateValue =
      this.state === "connected"
        ? "online"
        : this.state === "idle"
          ? "pending"
          : "offline";
    const action = this.state === "connected" ? "leave" : this.state === "idle" ? "approve" : "join";
    const actionLabel = this.pending
      ? "正在开启…"
      : this.state === "connected"
        ? "退出房间"
        : this.state === "idle"
          ? "同意并开启"
          : "重新连接";
    this.list.innerHTML = `<section class="tracera-direct-connect-card" data-state="${stateValue}" data-expired="${expired ? "true" : "false"}" aria-label="${escapeHtml(control.roomName || control.roomAddress)}"><div class="tracera-direct-connect-card__head"><div><h4 class="tracera-direct-connect-room-name">${escapeHtml(control.roomName || control.roomAddress)}</h4><p class="tracera-direct-connect-meta">房间 ${escapeHtml(control.roomAddress)}<br />有效至 ${escapeHtml(formatExpiry(control.expiresAt))}</p></div><span class="tracera-direct-connect-state" data-state="${stateValue}">${escapeHtml(stateLabel)}</span></div>${this.errorMessage ? `<p class="tracera-direct-connect-error" role="alert">${escapeHtml(this.errorMessage)}</p>` : ""}<div class="tracera-direct-connect-actions">${this.state === "connected" ? "" : '<button type="button" class="tracera-direct-connect-action" data-variant="secondary" data-action="dismiss">暂不连接</button>'}<button type="button" class="tracera-direct-connect-action" data-variant="${this.state === "connected" ? "secondary" : "primary"}" data-action="${action}" ${this.pending || expired ? "disabled" : ""} ${this.pending ? 'aria-busy="true"' : ""}>${escapeHtml(actionLabel)}</button></div></section>`;
  }

  update(control: PageSpyControlV2, state: DirectConnectUiState): void {
    this.control = control.state === "ready" ? control : null;
    this.state = state;
    this.bubble.style.display = this.control ? "flex" : "none";
    this.bubble.dataset.state =
      state === "connected" ? "online" : state === "idle" ? "pending" : "offline";
    this.bubble.setAttribute(
      "aria-label",
      state === "connected" ? "远程直连已开启，共 1 个房间" : "收到 1 个远程直连请求",
    );
    this.badge.textContent = this.control ? "1" : "";
    this.renderList();
    if (!this.control) this.close();
  }

  open(): void {
    if (!this.control) return;
    this.previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.modal.dataset.open = "true";
    this.bubble.setAttribute("aria-expanded", "true");
    setTimeout(() => {
      const preferred = this.dialog.querySelector<HTMLElement>(
        'button[data-action="approve"]:not([disabled]), button[data-action="join"]:not([disabled]), button[data-action="leave"]:not([disabled]), button[data-action="close"]',
      );
      (preferred ?? this.dialog).focus();
    }, 0);
  }

  close(): void {
    if (this.modal.dataset.open !== "true") return;
    this.modal.dataset.open = "false";
    this.bubble.setAttribute("aria-expanded", "false");
    const previousFocus = this.previousFocus;
    this.previousFocus = null;
    previousFocus?.focus();
  }

  destroy(): void {
    document.removeEventListener("keydown", this.handleDocumentKeydown);
    this.bubble.remove();
    this.modal.remove();
  }
}
