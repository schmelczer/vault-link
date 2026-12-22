// Keep URL parsing consistent across clients. The browser additionally requires
// HTTPS for non-loopback servers.
export function parseServerUrl(value: string): URL | undefined {
    if (!/^https?:\/\/[^/\s]/iu.test(value) || /[?#\\\p{Cc}]/u.test(value)) {
        return undefined;
    }

    try {
        const url = new URL(value);
        return url.hostname && !url.username && !url.password ? url : undefined;
    } catch {
        return undefined;
    }
}

export function isValidVaultName(value: string): boolean {
    const name = value.trim();

    return (
        name !== "" &&
        name !== "." &&
        name !== ".." &&
        !/[/\\\p{Cc}]/u.test(value)
    );
}
