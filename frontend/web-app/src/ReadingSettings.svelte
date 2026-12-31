<script lang="ts">
    import {
        reading,
        applyReading,
        defaults,
        minWidth,
        maxWidth
    } from "./theme";

    let values = $state({ ...reading });

    // Keep the sample readable at the narrowest setting and fill the frame at the widest.
    let previewWidth = $derived(
        60 + (40 * (values.width - minWidth)) / (maxWidth - minWidth)
    );

    $effect(() => {
        applyReading({ ...values });
    });
</script>

<details>
    <summary>Editor layout</summary>
    <label>
        Font size <input
            type="range"
            min="13"
            max="24"
            bind:value={values.size}
        /><span>{values.size}px</span>
    </label>
    <label>
        Line spacing <input
            type="range"
            min="1.2"
            max="2.2"
            step=".1"
            bind:value={values.leading}
        /><span>{values.leading}</span>
    </label>
    <label>
        Line width <input
            type="range"
            min={minWidth}
            max={maxWidth}
            bind:value={values.width}
        /><span>{values.width}ch</span>
    </label>

    <div class="preview-header">
        Preview
        <button class="text-btn" onclick={() => (values = { ...defaults })}>
            Reset layout
        </button>
    </div>
    <div class="preview-frame">
        <div
            class="editor-preview"
            role="document"
            aria-label="Editor preview"
            style:width={previewWidth + "%"}
        >
            <div class="md-h2">At dusk</div>
            Two herons flew low over the reeds on the far bank.
        </div>
    </div>
</details>

<style>
    label {
        display: grid;
        grid-template-columns: 7em minmax(0, 1fr) 4em;
        gap: 8px;
        align-items: center;
        padding: 6px 0;
    }
    span {
        text-align: right;
        color: var(--dim);
        font-variant-numeric: tabular-nums;
    }
    input {
        min-width: 0;
        width: 100%;
        accent-color: var(--accent);
    }

    .preview-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin: 10px 0 6px;
        font-size: 12px;
        font-weight: 600;
        color: var(--dim);
    }

    .preview-frame {
        border: 1px solid var(--line);
        border-radius: 7px;
        background: var(--panel);
        overflow: hidden;
    }

    .editor-preview {
        margin-inline: auto;
        padding: 12px 4%;
        background: var(--paper);
        overflow-wrap: anywhere;
    }
</style>
