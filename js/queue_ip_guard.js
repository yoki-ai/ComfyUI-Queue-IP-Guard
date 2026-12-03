import { app } from "../../scripts/app.js";

const DEFAULT_DENIED_MESSAGE = "您不能取消任务";
const DENIED_CODE = "queue_ip_guard";

function messageFromPayload(payload) {
    if (payload && typeof payload.error === "string" && payload.error.trim()) {
        return payload.error;
    }
    return DEFAULT_DENIED_MESSAGE;
}

function deniedMessageFromText(text) {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) {
        return "";
    }
    try {
        const payload = JSON.parse(text.slice(start, end + 1));
        if (!payload || payload.code !== DENIED_CODE) {
            return "";
        }
        return messageFromPayload(payload);
    } catch {
        return "";
    }
}

function asDeniedError(error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    const denied = deniedMessageFromText(message);
    if (denied) {
        return new Error(denied);
    }
    if (message.includes("403") && message.includes(DENIED_CODE)) {
        return new Error(DEFAULT_DENIED_MESSAGE);
    }
    return error;
}

function legacyGuardRoute(route) {
    const path = String(route ?? "").split("?")[0].replace(/\/+$/, "") || "/";
    if (path === "/interrupt" || path === "/api/interrupt") {
        return "/interrupt";
    }
    if (path === "/queue" || path === "/api/queue") {
        return "/queue";
    }
    if (path === "/prompt" || path === "/api/prompt") {
        return "/prompt";
    }
    return "";
}

let lastDeniedNoticeAt = 0;

function showToast(severity, summary, life = 3500) {
    const toast = app.extensionManager?.toast;
    if (toast && typeof toast.add === "function") {
        toast.add({
            severity,
            summary,
            life,
        });
    }
}

function showDenied(message) {
    const now = Date.now();
    if (now - lastDeniedNoticeAt < 1500) {
        return;
    }
    lastDeniedNoticeAt = now;
    showToast("error", message, 4000);
}

const STYLE_ID = "queue-ip-guard-prompt-lock-style";
const SWITCH_ATTR = "data-queue-ip-guard-lock";

function ensureSwitchStyles() {
    if (document.getElementById(STYLE_ID)) {
        return;
    }
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
        [data-queue-ip-guard-row="1"] {
            display: flex !important;
            align-items: center !important;
            justify-content: space-between !important;
            gap: 8px !important;
            overflow-x: visible !important;
        }
        [${SWITCH_ATTR}="1"] {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            margin-left: auto;
            flex-shrink: 0;
            padding: 3px 8px;
            border-radius: 999px;
            border: 1px solid rgba(255, 255, 255, 0.12);
            background: rgba(255, 255, 255, 0.05);
            color: var(--fg-color, #d4d4d8);
            font-size: 12px;
            line-height: 1;
            cursor: pointer;
            user-select: none;
            transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, opacity 0.15s ease;
        }
        [${SWITCH_ATTR}="1"]:hover:not(:disabled) {
            background: rgba(255, 255, 255, 0.1);
            border-color: rgba(255, 255, 255, 0.22);
        }
        [${SWITCH_ATTR}="1"]:disabled {
            opacity: 0.6;
            cursor: wait;
        }
        [${SWITCH_ATTR}="1"][aria-checked="true"] {
            background: rgba(239, 68, 68, 0.16);
            border-color: rgba(239, 68, 68, 0.45);
            color: #fca5a5;
        }
        [${SWITCH_ATTR}="1"] .qig-track {
            position: relative;
            display: inline-block;
            width: 28px;
            height: 16px;
            border-radius: 999px;
            background: rgba(255, 255, 255, 0.22);
            transition: background-color 0.15s ease;
            flex-shrink: 0;
        }
        [${SWITCH_ATTR}="1"][aria-checked="true"] .qig-track {
            background: #ef4444;
        }
        [${SWITCH_ATTR}="1"] .qig-thumb {
            position: absolute;
            top: 2px;
            left: 2px;
            width: 12px;
            height: 12px;
            border-radius: 50%;
            background: #ffffff;
            transition: transform 0.15s ease;
        }
        [${SWITCH_ATTR}="1"][aria-checked="true"] .qig-thumb {
            transform: translateX(12px);
        }
        [${SWITCH_ATTR}="1"] .qig-label {
            white-space: nowrap;
        }
    `;
    document.head.appendChild(style);
}

function findJobHistoryTabRow(sidebar) {
    const tablist = sidebar.querySelector('[role="tablist"]');
    if (tablist && tablist.parentElement) {
        return tablist.parentElement;
    }
    const overflowRow = sidebar.querySelector("div.overflow-x-auto");
    if (overflowRow) {
        return overflowRow;
    }
    return null;
}

function findPromptLockRow() {
    const sidebar = document.querySelector('[data-testid="job-history-sidebar"]');
    if (sidebar) {
        return findJobHistoryTabRow(sidebar);
    }

    // Local frontend 1.35.9: QueueProgressOverlay > QueueOverlayExpanded >
    // JobFiltersBar. Scope the class selector to the queue overlay so other
    // horizontally scrolling panels cannot receive the switch.
    const overlay = document.querySelector(
        '.pointer-events-auto.w-\\[350px\\].max-h-\\[60vh\\]'
    );
    const tabs = overlay?.querySelector('div.overflow-x-auto > div.inline-flex.whitespace-nowrap');
    return tabs?.parentElement?.parentElement ?? null;
}

function createPromptLockController(api) {
    const state = {
        allowed: false,
        enabled: false,
        busy: false,
    };

    let observer = null;

    function updateButtonVisual(button) {
        button.setAttribute("aria-checked", state.enabled ? "true" : "false");
        button.disabled = state.busy;
        button.title = state.enabled
            ? "已开启：仅白名单 IP 可提交新任务（点击关闭）"
            : "已关闭：允许所有用户提交新任务（点击开启）";
    }

    function syncAllButtons() {
        document.querySelectorAll(`[${SWITCH_ATTR}="1"]`).forEach(updateButtonVisual);
    }

    async function toggleLock() {
        if (state.busy) {
            return;
        }
        const nextEnabled = !state.enabled;
        state.busy = true;
        syncAllButtons();
        try {
            const response = await api.fetchApi("/queue_ip_guard/prompt_lock", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ enabled: nextEnabled }),
            });
            if (!response.ok) {
                const denied = await deniedMessageFromResponse(response);
                showToast("error", denied || "切换任务提交限制失败");
                return;
            }
            const payload = await response.json();
            state.enabled = Boolean(payload?.block_prompt_submit);
            showToast(
                state.enabled ? "warn" : "info",
                state.enabled
                    ? "已开启任务提交限制（仅白名单可提交）"
                    : "已关闭任务提交限制",
                2500
            );
        } catch {
            showToast("error", "切换任务提交限制失败");
        } finally {
            state.busy = false;
            syncAllButtons();
        }
    }

    function mountIntoSidebar() {
        if (!state.allowed) {
            return;
        }
        const row = findPromptLockRow();
        if (!row) {
            return;
        }
        const existing = row.querySelector(`[${SWITCH_ATTR}="1"]`);
        if (existing) {
            updateButtonVisual(existing);
            return;
        }

        ensureSwitchStyles();
        row.setAttribute("data-queue-ip-guard-row", "1");

        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "switch");
        button.setAttribute("aria-label", "锁定提交");
        button.setAttribute(SWITCH_ATTR, "1");
        button.innerHTML =
            '<span class="qig-label">锁定提交</span>' +
            '<span class="qig-track"><span class="qig-thumb"></span></span>';
        button.addEventListener("click", (event) => {
            event.stopPropagation();
            void toggleLock();
        });
        updateButtonVisual(button);
        row.appendChild(button);
    }

    function startObserver() {
        if (observer || !document.body) {
            return;
        }
        observer = new MutationObserver(() => {
            mountIntoSidebar();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        mountIntoSidebar();
    }

    async function refreshStatus() {
        try {
            const response = await api.fetchApi("/queue_ip_guard/status");
            if (!response.ok) {
                return;
            }
            const payload = await response.json();
            if (!payload || payload.is_allowed !== true) {
                state.allowed = false;
                document.querySelectorAll(`[${SWITCH_ATTR}="1"]`).forEach((button) => button.remove());
                return;
            }
            state.allowed = true;
            state.enabled = Boolean(payload.block_prompt_submit);
            startObserver();
            syncAllButtons();
        } catch {
            // Silently ignore if the backend route is unavailable.
        }
    }

    async function init() {
        if (typeof api.addEventListener === "function") {
            api.addEventListener("queue_ip_guard.state", (event) => {
                const detail = event?.detail;
                if (detail && typeof detail.block_prompt_submit === "boolean") {
                    state.enabled = detail.block_prompt_submit;
                    syncAllButtons();
                }
            });
            api.addEventListener("reconnected", () => void refreshStatus());
        }
        await refreshStatus();
    }

    return { init };
}

async function deniedMessageFromResponse(response) {
    if (!response || response.status !== 403 || typeof response.clone !== "function") {
        return "";
    }
    try {
        const payload = await response.clone().json();
        if (!payload || payload.code !== DENIED_CODE) {
            return "";
        }
        return messageFromPayload(payload);
    } catch {
        return "";
    }
}

app.registerExtension({
    name: "ComfyUI.QueueIPGuard",
    async setup() {
        const api = app.api;
        if (!api) {
            return;
        }

        if (typeof api.cancelJob === "function") {
            const cancelJob = api.cancelJob.bind(api);
            api.cancelJob = async function (jobId) {
                try {
                    return await cancelJob(jobId);
                } catch (error) {
                    throw asDeniedError(error);
                }
            };
        }

        if (typeof api.cancelJobs === "function") {
            const cancelJobs = api.cancelJobs.bind(api);
            api.cancelJobs = async function (jobIds) {
                try {
                    return await cancelJobs(jobIds);
                } catch (error) {
                    throw asDeniedError(error);
                }
            };
        }

        if (typeof api.fetchApi === "function") {
            const fetchApi = api.fetchApi.bind(api);
            api.fetchApi = async function (route, options) {
                const response = await fetchApi(route, options);
                const method = String(options?.method ?? "GET").toUpperCase();
                if (method === "POST" && legacyGuardRoute(route)) {
                    const denied = await deniedMessageFromResponse(response);
                    if (denied) {
                        showDenied(denied);
                    }
                }
                return response;
            };
        }

        if (typeof api.clearItems === "function" && typeof api.fetchApi === "function") {
            api.clearItems = async function (type) {
                const response = await api.fetchApi(`/${type}`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ clear: true }),
                });
                const denied = await deniedMessageFromResponse(response);
                if (denied) {
                    const error = new Error(denied);
                    error.queueIpGuard = true;
                    throw error;
                }
            };
        }

        const clearCommand = app.extensionManager?.command?.getCommand?.("Comfy.ClearPendingTasks");
        if (clearCommand && typeof clearCommand.function === "function") {
            const clearPendingTasks = clearCommand.function.bind(clearCommand);
            clearCommand.function = async function (...args) {
                try {
                    return await clearPendingTasks(...args);
                } catch (error) {
                    if (error && error.queueIpGuard) {
                        return;
                    }
                    throw error;
                }
            };
        }

        const lockController = createPromptLockController(api);
        void lockController.init();
    },
});
