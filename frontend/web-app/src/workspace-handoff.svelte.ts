import { onMount } from "svelte";
import { coordinateWriter } from "./workspace-writer";
import type { Workspace } from "./workspace.svelte";
import type { UndoAction } from "./storage";
import { message } from "./forms.svelte";

interface HandoffOptions {
    workspace: Workspace;
    dialog: () => HTMLDialogElement;
    busy: () => boolean;
    report: (error: unknown) => void;
    offer: (action: UndoAction) => void;
    refreshStorage: () => Promise<void>;
    dismissToast: () => void;
}

export function useWorkspaceHandoff({
    workspace,
    dialog,
    busy,
    report,
    offer,
    refreshStorage,
    dismissToast
}: HandoffOptions): { fatal: string; waiting: string } {
    const state = $state({ fatal: "", waiting: "" });
    let idle: PromiseWithResolvers<undefined> | undefined = undefined;

    $effect(() => {
        if (!busy()) {
            idle?.resolve(undefined);
            idle = undefined;
        }
    });

    async function saveBeforeHandoff(): Promise<void> {
        // A modal makes the whole workspace inert, including other dialogs.
        // Closing it on return restores focus to the previous editor.
        dialog().showModal();

        try {
            if (busy()) {
                idle = Promise.withResolvers<undefined>();
                await idle.promise;
            }

            await workspace.current?.pendingRename;

            while (workspace.current?.dirty === true) {
                await workspace.current.flush();
            }
        } catch (error) {
            dialog().close();
            throw error;
        }
    }

    onMount(() => {
        if (!window.isSecureContext || !("locks" in navigator)) {
            state.fatal =
                "Open this workspace over HTTPS or localhost in a browser with Web Locks support.";
            return;
        }

        const stop = coordinateWriter({
            open: async () => {
                await workspace.open();
                workspace.db.onUndo = offer;
                void refreshStorage();
                dialog().close();
            },
            save: saveBeforeHandoff,
            close: async () => {
                await workspace.close();
                dismissToast();
            },
            waiting: (text) => {
                state.waiting = text;
            },
            report,
            fatal: (error) => {
                state.fatal = message(error);
            }
        });

        const resume = (): void => {
            if (dialog().open) {
                return;
            }

            if (document.hidden) {
                void workspace.current?.flush().catch(report);
            } else {
                void refreshStorage();
                workspace.sync.reconnect();
            }
        };

        const leave = (event: BeforeUnloadEvent): void => {
            if (workspace.current?.dirty === true) {
                event.preventDefault();
            }
        };

        window.addEventListener("beforeunload", leave);
        document.addEventListener("visibilitychange", resume);

        return (): void => {
            window.removeEventListener("beforeunload", leave);
            document.removeEventListener("visibilitychange", resume);
            stop();
        };
    });

    return state;
}
