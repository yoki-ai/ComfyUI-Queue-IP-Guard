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
    return "";
}

let lastDeniedNoticeAt = 0;

function showDenied(message) {
    const now = Date.now();
    if (now - lastDeniedNoticeAt < 1500) {
        return;
    }
    lastDeniedNoticeAt = now;
    const toast = app.extensionManager?.toast;
    if (toast && typeof toast.add === "function") {
        toast.add({
            severity: "error",
            summary: message,
            life: 4000,
        });
    }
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
    },
});
