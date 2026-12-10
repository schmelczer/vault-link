<script lang="ts">
    import { untrack } from "svelte";
    import Cloud from "@lucide/svelte/icons/cloud";
    import type { SyncClient } from "sync-client";
    import { serverURL } from "./endpoint";
    import { formatBytes } from "./files";
    let {
        client,
        bound,
        stateLabel,
        lastError,
        storage,
        used,
        close,
        persist,
        busy = $bindable(false)
    }: {
        client?: SyncClient;
        bound: boolean;
        stateLabel: string;
        lastError: string;
        storage?: { quota: number; usage: number };
        used: number;
        close: () => void;
        persist: () => void;
        busy?: boolean;
    } = $props();
    const prefs = untrack(() => client?.settings);
    let endpoint = $state(prefs?.remoteUri || location.origin);
    let vaultName = $state(prefs?.vaultName || "default");
    let token = $state(prefs?.token || "");
    let error = $state("");
    async function save(pause = false) {
        if (!client || busy) {
            return;
        }
        busy = true;
        error = "";
        try {
            if (pause) {
                await client.setSetting("isSyncEnabled", false);
            } else {
                const name = vaultName.trim();
                if (!name || name === "." || name === ".." || /[\/\\\p{Cc}]/u.test(name)) {
                    throw new Error(
                        "Enter a vault name without path separators or control characters."
                    );
                }
                if (!token.trim()) {
                    throw new Error("Enter an access token.");
                }
                await client.setSettings(
                    {
                        remoteUri: serverURL(endpoint),
                        vaultName: name,
                        token: token.trim(),
                        isSyncEnabled: true,
                        syncIntervalMs: 60000,
                        networkRetryIntervalMs: 10000
                    },
                    { waitForSync: false }
                );
                persist();
            }
            close();
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        } finally {
            busy = false;
        }
    }
</script>

<form
    onsubmit={(e) => {
        e.preventDefault();
        void save();
    }}
>
    <div class="settings-status">
        <span class="tile sage"><Cloud size={19} /></span><strong>{stateLabel}</strong>
    </div>
    {#if lastError}<p class="notice" role="alert">{lastError}</p>{/if}
    {#if client}
        <label
            >Server URL<input
                type="url"
                required
                readonly={bound}
                bind:value={endpoint}
                autocomplete="url"
            /></label
        >
        <label
            >Vault name<input
                required
                readonly={bound}
                bind:value={vaultName}
                autocomplete="off"
            /></label
        >
        {#if bound}<p class="hint">
                This workspace’s sync history belongs to this server and vault.
            </p>{/if}
        <label
            >Access token<input
                type="password"
                required
                bind:value={token}
                autocomplete="off"
                spellcheck="false"
            /></label
        >
        <p class="hint">
            Connecting syncs this workspace’s files. The token is stored on this device.
        </p>
    {/if}
    <details>
        <summary>Browser storage</summary>
        <p>
            {#if storage}{formatBytes(Math.max(0, storage.quota - storage.usage))} available for this
                site (estimated).{:else}{formatBytes(used)} in workspace files.{/if}
        </p>
    </details>
    {#if error}<p class="notice" role="alert">{error}</p>{/if}
    <div class="actions">
        {#if prefs?.isSyncEnabled}<button
                type="button"
                class="text-btn"
                disabled={busy}
                onclick={() => save(true)}>Pause sync</button
            >{/if}
        <div class="flex-space"></div>
        <button type="button" class="secondary" disabled={busy} onclick={close}>Cancel</button>
        {#if client}<button class="primary" disabled={busy}
                >{prefs?.isSyncEnabled ? "Save settings" : "Connect vault"}</button
            >{/if}
    </div>
</form>
