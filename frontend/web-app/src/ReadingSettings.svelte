<script lang="ts">
    import { reading, applyReading, defaults } from "./theme";
    let values = $state({...reading});
    $effect(() => { applyReading({...values}); });
</script>
<details>
    <summary>Editor layout</summary>
    <label>Font size <input type="range" min="13" max="24" bind:value={values.size}/><span>{values.size}px</span></label>
    <label>Line spacing <input type="range" min="1.2" max="2.2" step=".1" bind:value={values.leading}/><span>{values.leading}</span></label>
    <label>Content width <input type="range" min="560" max="1500" step="10" bind:value={values.width}/><span>{values.width}px</span></label>
    <button class="text-btn" onclick={() => values = {...defaults}}>Reset layout</button>
</details>
<style>
    details { margin-bottom: 14px; font-size: 13px; color:var(--ink); }
    summary { cursor:pointer; padding-block:5px; font-weight: 600; }
    label { display:grid; grid-template-columns: 7em minmax(0, 1fr) 4em; gap:8px; align-items:center; padding:6px 0; }
    span { text-align:right; color:var(--dim); font-variant-numeric:tabular-nums; }
    input { min-width:0; width: 100%; accent-color:var(--accent); }
</style>
