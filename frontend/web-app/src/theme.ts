const system = matchMedia("(prefers-color-scheme: dark)");
const key = "vaultlink-theme";

function readTheme(): string {
    try {
        const value = localStorage.getItem(key);
        if (value === "light" || value === "dark") {
            return value;
        }
    } catch {
        // Storage may be unavailable in a private browser session.
    }

    return "system";
}

export let theme = readTheme();

function apply(): void {
    const dark = theme === "system" ? system.matches : theme === "dark";
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", dark ? "#201e20" : "#fffefb");
}

export function setTheme(value: string): void {
    theme = value;
    apply();

    try {
        localStorage.setItem(key, theme);
    } catch {
        // Keep the choice until the tab closes.
    }
}

apply();
system.addEventListener("change", apply);

export const minWidth = 40;
export const maxWidth = 140;
export const defaults = { size: 16, leading: 1.7, width: 80 };

const preference = "vaultlink-reading";

export const reading = { ...defaults };

export function applyReading(value: typeof defaults): void {
    Object.assign(reading, value);
    const { style } = document.documentElement;
    style.setProperty("--editor-size", reading.size + "px");
    style.setProperty("--editor-leading", String(reading.leading));
    style.setProperty("--editor-width", reading.width + "ch");

    try {
        localStorage.setItem(preference, JSON.stringify(reading));
    } catch {
        /* Session only. */
    }
}

try {
    const saved: unknown = JSON.parse(
        localStorage.getItem(preference) ?? "null"
    );

    if (
        saved !== null &&
        typeof saved === "object" &&
        "size" in saved &&
        "leading" in saved &&
        "width" in saved &&
        typeof saved.size === "number" &&
        saved.size >= 13 &&
        saved.size <= 24 &&
        typeof saved.leading === "number" &&
        saved.leading >= 1.2 &&
        saved.leading <= 2.2 &&
        typeof saved.width === "number"
    ) {
        // Keep the same number of slider steps from the old 930px default.
        const width =
            saved.width >= 560 && saved.width <= 1500
                ? defaults.width + Math.round((saved.width - 930) / 10)
                : saved.width;

        if (Number.isInteger(width) && width >= minWidth && width <= maxWidth) {
            applyReading({ size: saved.size, leading: saved.leading, width });
        }
    }
} catch {
    /* Ignore malformed or unavailable browser preferences. */
}
