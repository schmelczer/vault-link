<script lang="ts">
    import { onMount } from "svelte";

    const key = "vaultlink-sidebar-width";
    const min = 210;
    let maximum = $state(480);
    let preferred = $state<number>();
    let fallback = $state(248);

    let { width = $bindable(248) }: { width?: number } = $props();

    $effect(() => {
        width = Math.min(maximum, preferred ?? fallback);
    });

    let moving = $state(false);
    let offset = 0;

    onMount(() => {
        function resize() {
            maximum = Math.max(
                min,
                Math.min(480, Math.floor(window.innerWidth * 0.45))
            );
            fallback =
                window.innerWidth < 1001
                    ? 210
                    : window.innerWidth >= 1500
                      ? 270
                      : 248;
        }

        resize();

        try {
            const saved = Number(localStorage.getItem(key));
            if (saved >= min && saved <= 480) {
                preferred = saved;
            }
        } catch {
            /* Storage can be disabled. */
        }

        window.addEventListener("resize", resize);

        return () => window.removeEventListener("resize", resize);
    });

    function save() {
        try {
            if (preferred === undefined) {
                localStorage.removeItem(key);
            } else {
                localStorage.setItem(key, String(preferred));
            }
        } catch {
            /* Resizing still works for this visit. */
        }
    }

    function adjust(next: number) {
        preferred = Math.round(Math.min(maximum, Math.max(min, next)));
    }

    function keydown(event: KeyboardEvent) {
        switch (event.key) {
            case "ArrowLeft":
                adjust(width - 16);
                break;
            case "ArrowRight":
                adjust(width + 16);
                break;
            case "Home":
                adjust(min);
                break;
            case "End":
                adjust(maximum);
                break;
            case "Enter":
                preferred = undefined;
                break;
            default:
                return;
        }

        event.preventDefault();
        save();
    }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (a focusable separator is a keyboard-adjustable window splitter) -->
<div
    class="divider"
    class:moving
    role="separator"
    aria-label="Resize sidebar"
    aria-orientation="vertical"
    aria-valuemin={min}
    aria-valuemax={maximum}
    aria-valuenow={width}
    tabindex="0"
    title="Drag to resize · Double-click to reset"
    style:left={width + "px"}
    onpointerdown={(e) => {
        if (e.button !== 0) {
            return;
        }

        e.currentTarget.setPointerCapture(e.pointerId);
        offset = e.clientX - width;
        moving = true;
    }}
    onpointermove={(e) => {
        if (moving) {
            adjust(e.clientX - offset);
        }
    }}
    onlostpointercapture={() => {
        moving = false;
        save();
    }}
    ondblclick={() => {
        preferred = undefined;
        save();
    }}
    onkeydown={keydown}
></div>

<style>
    .divider {
        position: absolute;
        inset-block: 0;
        z-index: 4;
        margin-left: -5px;
        width: 9px;
        touch-action: none;
        cursor: col-resize;
        outline: none;
    }

    .divider:is(:hover, :focus-visible, .moving)::before {
        content: "";
        display: block;
        width: 2px;
        margin-left: 4px;
        height: 100%;
        background: var(--coral);
    }

    @media (max-width: 760px) {
        .divider {
            display: none;
        }
    }
</style>
