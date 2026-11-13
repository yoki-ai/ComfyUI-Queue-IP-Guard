import { app } from "../../scripts/app.js";

const DENIED_MESSAGE = "您不能取消任务";
const DENIED_CODE = "queue_ip_guard";

function isGuardDenial(error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return message.includes("403") && (message.includes(DENIED_CODE) || message.includes(DENIED_MESSAGE));
}

function asDeniedError(error) {
    if (isGuardDenial(error)) {
        return new Error(DENIED_MESSAGE);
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

function showDenied() {
    const now = Date.now();
    if (now - lastDeniedNoticeAt < 1500) {
        return;
    }
    lastDeniedNoticeAt = now;
    const toast = app.extensionManager?.toast;
    if (toast && typeof toast.add === "function") {
        toast.add({
            severity: "error",
            summary: DENIED_MESSAGE,
            life: 4000,
        });
    }
}

async function isGuardResponse(response) {
    if (!response || response.status !== 403 || typeof response.clone !== "function") {
        return false;
    }
    try {
        const payload = await response.clone().json();
        return Boolean(payload) && (payload.code === DENIED_CODE || payload.error === DENIED_MESSAGE);
    } catch {
        return false;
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
                if (method === "POST" && legacyGuardRoute(route) && await isGuardResponse(response)) {
                    showDenied();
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
                if (await isGuardResponse(response)) {
                    const error = new Error(DENIED_MESSAGE);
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
