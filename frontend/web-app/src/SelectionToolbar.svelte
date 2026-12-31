<script lang="ts">
    import type { EditorSelection } from "@codemirror/state";
    import type { EditorView } from "@codemirror/view";
    import { searchPanelOpen } from "@codemirror/search";
    import Bold from "@lucide/svelte/icons/bold";
    import Italic from "@lucide/svelte/icons/italic";
    import Heading from "@lucide/svelte/icons/heading-2";
    import List from "@lucide/svelte/icons/list";
    import Check from "@lucide/svelte/icons/list-todo";
    import { format } from "./editor-commands";

    let { view, selection }: { view: EditorView; selection: EditorSelection } =
        $props();

    const commands = [
        ["bold", "Bold", Bold],
        ["italic", "Italic", Italic],
        ["heading", "Heading", Heading],
        ["bullet", "Bulleted list", List],
        ["task", "Task list", Check]
    ] as const;

    let panel = $state<HTMLDivElement>();
    let point = $state<{ x: number; y: number }>();

    $effect(() => {
        const { from, to, head } = selection.main;
        const editor = view;
        point = undefined;

        if (from === to) {
            return;
        }

        let frame = 0;

        function position() {
            cancelAnimationFrame(frame);

            frame = requestAnimationFrame(() => {
                if (
                    (!editor.hasFocus &&
                        !panel?.contains(document.activeElement)) ||
                    searchPanelOpen(editor.state)
                ) {
                    point = undefined;
                    return;
                }

                const start = editor.coordsAtPos(from, 1),
                    end = editor.coordsAtPos(to, -1);
                const box = head === from ? start : end;
                const top =
                    editor.dom
                        .closest("article")
                        ?.querySelector(".formatbar")
                        ?.getBoundingClientRect().bottom ?? 50;

                if (!box || box.top < top || box.bottom > window.innerHeight) {
                    point = undefined;
                    return;
                }

                const mid =
                    start && end && start.top === end.top
                        ? (start.left + end.right) / 2
                        : box.left;

                point = {
                    x: Math.round(
                        Math.max(99, Math.min(window.innerWidth - 99, mid))
                    ),
                    y: Math.round(
                        box.top - top > 50 ? box.top - 49 : box.bottom + 6
                    )
                };
            });
        }

        const controller = new AbortController();

        for (const name of ["scroll", "resize", "focusin", "focusout"]) {
            window.addEventListener(name, position, {
                capture: true,
                signal: controller.signal
            });
        }

        position();

        return () => {
            controller.abort();
            cancelAnimationFrame(frame);
        };
    });
</script>

{#if point}
    <div
        role="toolbar"
        aria-label="Format selection"
        bind:this={panel}
        style:left={point.x + "px"}
        style:top={point.y + "px"}
    >
        {#each commands as [command, label, Icon] (command)}
            <button
                class="icon"
                title={label}
                aria-label={"Selection " + label}
                onmousedown={(e) => e.preventDefault()}
                onclick={() => format(view, command)}
            >
                <Icon size={16} />
            </button>
        {/each}
    </div>
{/if}

<style>
    div {
        position: fixed;
        z-index: 6;
        transform: translateX(-50%);
        background: var(--paper);
        border: 1px solid var(--line);
        border-radius: 10px;
        display: flex;
        align-items: center;
        padding: 4px;
        box-shadow: 0 5px 20px #20171626;
    }

    .icon {
        width: 34px;
        height: 31px;
        color: var(--ink);
    }
    .icon:hover {
        color: var(--coral);
        background: var(--light-coral);
    }
</style>
