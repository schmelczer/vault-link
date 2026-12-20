export function serverURL(value: string): string {
    const uri = new URL(value.trim());

    if (
        uri.username ||
        uri.password ||
        uri.search ||
        uri.hash ||
        !["https:", "http:"].includes(uri.protocol)
    ) {
        throw new Error("Enter the server’s HTTP or HTTPS base URL.");
    }

    if (
        uri.protocol === "http:" &&
        !["localhost", "[::1]"].includes(uri.hostname) &&
        !/^127\.\d+\.\d+\.\d+$/u.test(uri.hostname)
    ) {
        throw new Error("Use HTTPS for a remote sync server.");
    }

    return uri.href.replace(/\/$/u, "");
}
