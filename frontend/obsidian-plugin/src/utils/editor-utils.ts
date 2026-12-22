export function getRandomColor(name: string): string {
    let hash = 0;

    for (let i = 0; i < name.length; i++) {
        hash = (hash << 5) - hash + name.charCodeAt(i);
        hash |= 0;
    }

    const normalised = hash / 0x7fffffff;
    return `oklch(0.58 0.15 ${Math.round(Math.abs(normalised * 360))})`;
}

// Send the first edit immediately and coalesce further changes in each window.
export class FileChanges {
    private readonly pending = new Set<string>();
    private timer: ReturnType<typeof setTimeout> | undefined;

    public constructor(private readonly notify: (paths: string[]) => void) {}

    public add(path: string): void {
        this.pending.add(path);

        if (this.timer === undefined) {
            this.flush();
        }
    }

    public dispose(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.pending.clear();
    }

    private flush(): void {
        this.timer = undefined;

        if (this.pending.size === 0) {
            return;
        }

        this.timer = setTimeout(() => {
            this.flush();
        }, 250);

        const paths = [...this.pending];
        this.pending.clear();
        this.notify(paths);
    }
}
