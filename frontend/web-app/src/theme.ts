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

export const defaults = { size: 16, leading: 1.7, width: 930 };

const preference = "vaultlink-reading";

export const reading = { ...defaults };

export function applyReading(value: typeof defaults): void {
    Object.assign(reading, value);
    const { style } = document.documentElement;
    style.setProperty("--editor-size", reading.size + "px");
    style.setProperty("--editor-leading", String(reading.leading));
    style.setProperty("--editor-width", reading.width + "px");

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
        typeof saved.width === "number" &&
        saved.width >= 560 &&
        saved.width <= 1500
    ) {
        applyReading({
            size: saved.size,
            leading: saved.leading,
            width: saved.width
        });
    }
} catch {
    /* Ignore malformed or unavailable browser preferences. */
}
