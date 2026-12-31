import { SyncError } from "sync-client";
import { syncFailureMessage } from "sync-client/presentation";

export function message(error: unknown): string {
    if (error instanceof SyncError) {
        return syncFailureMessage(error.failure);
    }

    if (error instanceof DOMException && error.name === "QuotaExceededError") {
        return "Device storage is full. Free space and retry.";
    }

    return error instanceof Error ? error.message : String(error);
}

// A dialog can be dismissed while its operation is still running. Let the
// owner keep the busy flag until completion, even after the form unmounts.
export class Submission {
    public busy = $state(false);
    public error = $state("");

    public async run(action: () => Promise<void>): Promise<void> {
        if (this.busy) {
            return;
        }

        this.busy = true;
        this.error = "";

        try {
            await action();
        } catch (error) {
            this.error = message(error);
        } finally {
            this.busy = false;
        }
    }
}
