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
