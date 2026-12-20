import { writable } from "svelte/store";

export const offlineShell = writable<"pending" | "ready" | "failed">("pending");

export async function installShell(): Promise<void> {
    try {
        const registration = await navigator.serviceWorker.register("./sw.js");

        function observe(): void {
            if (registration.active) {
                offlineShell.set("ready");
            }

            const worker = registration.installing ?? registration.waiting;
            if (!worker) {
                return;
            }

            const update = (): void => {
                if (worker.state === "activated" || registration.active) {
                    offlineShell.set("ready");
                } else if (worker.state === "redundant") {
                    offlineShell.set("failed");
                }
            };

            worker.addEventListener("statechange", update);
            update();
        }

        registration.addEventListener("updatefound", observe);
        observe();
    } catch {
        offlineShell.set("failed");
    }
}
