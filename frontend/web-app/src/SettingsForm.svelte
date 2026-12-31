<script lang="ts">
    import type { Submission } from "./forms.svelte";
    import { onDestroy, untrack } from "svelte";
    import Cloud from "@lucide/svelte/icons/cloud";
    import Monitor from "@lucide/svelte/icons/monitor";
    import Moon from "@lucide/svelte/icons/moon";
    import Sun from "@lucide/svelte/icons/sun";
    import {
        isValidVaultName,
        type FirstSyncPreview,
        type SyncClient
    } from "sync-client";
    import {
        formatBytes,
        previewGroups,
        previewNote
    } from "sync-client/presentation";
    import { serverURL } from "./endpoint";
    import ReadingSettings from "./ReadingSettings.svelte";
    import { theme, setTheme } from "./theme";

    let {
        client,
        bound,
        stateLabel,
        lastError,
        storage,
        used,
        close,
        persist,
        form
    }: {
        client: SyncClient | undefined;
        bound: boolean;
        stateLabel: string;
        lastError: string;
        storage: { quota: number; usage: number } | undefined;
        used: number;
        close: () => void;
        persist: () => void;
        form: Submission;
    } = $props();

    const themes = [
        ["system", "System", Monitor],
        ["light", "Light", Sun],
        ["dark", "Dark", Moon]
    ] as const;

    const prefs = untrack(() => client?.settings);
    let endpoint = $state(prefs?.remoteUri || location.origin);
    let vaultName = $state(prefs?.vaultName || "default");
    let token = $state(prefs?.token || "");

    const connection = $derived(
        bound && client ? client.settings : { remoteUri: endpoint, vaultName }
    );

    let preview = $state.raw<FirstSyncPreview>();
    let request = $state.raw<AbortController>();

    function clearPreview() {
        request?.abort();
        request = undefined;
        preview = undefined;
    }

    onDestroy(clearPreview);

    function credentials() {
        const name = connection.vaultName.trim();

        if (!isValidVaultName(name)) {
            throw new Error(
                "Enter a vault name without path separators or control characters."
            );
        }

        if (!token.trim()) {
            throw new Error("Enter an access token.");
        }

        return {
            remoteUri: serverURL(connection.remoteUri),
            vaultName: name,
            token: token.trim()
        };
    }

    function compare() {
        return form.run(async () => {
            if (!client) {
                return;
            }

            const controller = new AbortController();
            request = controller;
            preview = undefined;

            try {
                const result = await client.previewFirstSync(
                    credentials(),
                    controller.signal
                );

                if (!controller.signal.aborted) {
                    preview = result;
                }
            } catch (error) {
                if (!controller.signal.aborted) {
                    throw error;
                }
            } finally {
                request = undefined;
            }
        });
    }

    function save(pause = false) {
        return form.run(async () => {
            if (!client) {
                return;
            }

            if (pause) {
                await client.setSettings({ isSyncEnabled: false });
            } else {
                await client.setSettings(
                    {
                        ...credentials(),
                        isSyncEnabled: true,
                        syncIntervalMs: 60000,
                        networkRetryIntervalMs: 10000
                    },
                    { waitForSync: false }
                );

                persist();
            }

            close();
        });
    }
</script>

<div class="appearance">
    <span id="appearance-label">Appearance</span>
    <div class="themes" role="radiogroup" aria-labelledby="appearance-label">
        {#each themes as [value, label, Icon] (value)}
            <label>
                <input
                    type="radio"
                    name="theme"
                    {value}
                    defaultChecked={theme === value}
                    onchange={() => setTheme(value)}
                />
                <Icon size={16} />{label}
            </label>
        {/each}
    </div>
</div>

<ReadingSettings />
<form
    oninput={clearPreview}
    onsubmit={(e) => {
        e.preventDefault();
        void save();
    }}
>
    <div class="settings-status">
        <span class="tile sage"><Cloud size={19} /></span><strong>
            {stateLabel}
        </strong>
    </div>
    {#if lastError}<p class="notice" role="alert">{lastError}</p>{/if}
    {#if client}
        {#if bound}
            <dl>
                <dt>Server URL</dt>
                <dd>{connection.remoteUri}</dd>
                <dt>Vault name</dt>
                <dd>{connection.vaultName}</dd>
            </dl>
            <p class="hint">
                The server and vault are fixed after the first sync.
            </p>
        {:else}
            <label>
                Server URL
                <input
                    type="url"
                    required
                    bind:value={endpoint}
                    autocomplete="url"
                />
            </label>
            <label>
                Vault name
                <input required bind:value={vaultName} autocomplete="off" />
            </label>
        {/if}
        <label>
            Access token<input
                type="password"
                required
                bind:value={token}
                autocomplete="off"
                spellcheck="false"
            />
        </label>
        <p class="hint">
            Connecting syncs this workspace’s files. The token is stored on this
            device.
        </p>
        {#if !bound && !prefs?.isSyncEnabled}
            <button
                type="button"
                class="text-btn compare"
                disabled={form.busy && !request}
                onclick={() => (request ? clearPreview() : compare())}
            >
                {request ? "Cancel preview" : "Preview first sync"}
            </button>
            {#if preview}
                <section aria-label="First-sync preview">
                    <p class="hint" role="status">{previewNote}</p>
                    {#each previewGroups(preview) as [label, paths] (label)}
                        <details>
                            <summary>{label} ({paths.length})</summary>
                            {#if paths.length}
                                <ul>
                                    {#each paths as path, index (index)}<li>
                                            {path}
                                        </li>{/each}
                                </ul>
                            {:else}
                                <p>None</p>
                            {/if}
                        </details>
                    {/each}
                </section>
            {/if}
        {/if}
    {/if}
    <details>
        <summary>Browser storage</summary>
        <p>
            {#if storage}{formatBytes(
                    Math.max(0, storage.quota - storage.usage)
                )} available for this site (estimated).{:else}{formatBytes(
                    used
                )} in workspace files.{/if}
        </p>
    </details>
    {#if form.error}<p class="notice" role="alert">{form.error}</p>{/if}
    <div class="actions">
        {#if prefs?.isSyncEnabled}<button
                type="button"
                class="text-btn"
                disabled={form.busy}
                onclick={() => save(true)}
            >
                Pause sync
            </button>{/if}
        <div class="flex-space"></div>
        <button
            type="button"
            class="secondary"
            disabled={form.busy}
            onclick={close}
        >
            Cancel
        </button>
        {#if client}<button class="primary" disabled={form.busy}>
                {prefs?.isSyncEnabled ? "Save settings" : "Connect vault"}
            </button>{/if}
    </div>
</form>

<style>
    .compare {
        margin-bottom: 12px;
    }
    section {
        border-block: 1px solid var(--line);
        padding: 8px 0;
        margin-bottom: 12px;
    }
    section details {
        margin: 0;
    }
    section ul {
        max-height: 10rem;
        overflow: auto;
        overflow-wrap: anywhere;
        padding-left: 20px;
    }

    .appearance {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px 24px;
        font-size: 13px;
        font-weight: 600;
        margin-bottom: 14px;
    }

    .themes {
        flex: 1 1 260px;
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 3px;
        padding: 3px;
        border: 1px solid var(--line);
        border-radius: 9px;
        background: var(--panel);
    }

    .themes label {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 34px;
        border-radius: 6px;
        color: var(--dim);
    }

    .themes input {
        appearance: none;
        position: absolute;
        inset: 0;
        margin: 0;
        width: 100%;
        height: 100%;
        border-radius: inherit;
        cursor: pointer;
    }

    .themes label:hover {
        background: var(--hover);
        color: var(--ink);
    }

    .themes label:has(:checked) {
        background: var(--paper);
        color: var(--coral);
        outline: 1px solid var(--line);
        box-shadow: 0 1px 3px #27212214;
    }

    dl {
        display: grid;
        grid-template-columns: max-content minmax(0, 1fr);
        align-items: baseline;
        gap: 6px 14px;
        margin: 14px 0 0;
    }

    dt {
        font-size: 12px;
        font-weight: 600;
    }

    dd {
        margin: 0;
        overflow-wrap: anywhere;
    }
</style>
