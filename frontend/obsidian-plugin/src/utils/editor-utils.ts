export function getRandomColor(name: string): string {
    let hash = 0;

    for (let i = 0; i < name.length; i++) {
        hash = (hash << 5) - hash + name.charCodeAt(i);
        hash |= 0;
    }

    const normalised = hash / 0x7fffffff;
    return `oklch(0.58 0.15 ${Math.round(Math.abs(normalised * 360))})`;
}

export function lineAndColumnToPosition(
    text: string,
    line: number,
    column: number
): number {
    const lines = text.replaceAll("\r", "").split("\n");

    if (!Number.isInteger(line) || line < 0 || line >= lines.length) {
        throw new Error(`Line number ${line} is out of range.`);
    }

    const selectedLine = lines[line];
    if (column > selectedLine.length) {
        throw new Error(`Column number ${column} is out of range.`);
    }

    let position = 0;

    for (const precedingLine of lines.slice(0, line)) {
        position += precedingLine.length + 1;
    }

    return position + column;
}

export function positionToLineAndColumn(
    text: string,
    position: number
): { line: number; column: number } {
    if (position < 0) {
        throw new Error("Position cannot be negative");
    }

    const normalized = text.replaceAll("\r", "");
    if (position > normalized.length) {
        throw new Error(
            `Position ${position} exceeds text length ${normalized.length}`
        );
    }

    const lines = normalized.substring(0, position).split("\n");

    return {
        line: lines.length - 1,
        column: (lines.at(-1) ?? "").length
    };
}

// Coalesce calls during each interval; the first waiter runs the latest arguments.
export function rateLimit<Args extends unknown[], R>(
    fn: (...args: Args) => Promise<R>,
    minIntervalMs: number | (() => number)
): (...args: Args) => Promise<R | undefined> {
    let pending: Args | undefined = undefined;
    let cooldown: Promise<void> | undefined = undefined;

    return async (...args: Args): Promise<R | undefined> => {
        if (cooldown) {
            pending = args;
            await cooldown;

            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Other calls mutate pending while awaiting the cooldown.
            if (pending === undefined) {
                return;
            }

            args = pending;
            pending = undefined;
        }

        const interval =
            typeof minIntervalMs === "function"
                ? minIntervalMs()
                : minIntervalMs;
        cooldown = new Promise((resolve) => setTimeout(resolve, interval));

        return fn(...args);
    };
}
