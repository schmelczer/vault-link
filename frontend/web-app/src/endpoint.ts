import { validateServerUrl } from "sync-client";

export function serverURL(value: string): string {
    const uri = validateServerUrl(value.trim());

    if (
        uri.protocol === "http:" &&
        !["localhost", "[::1]"].includes(uri.hostname) &&
        !/^127\.\d+\.\d+\.\d+$/u.test(uri.hostname)
    ) {
        throw new Error("Use HTTPS for a remote sync server.");
    }

    return uri.href.replace(/\/+$/u, "");
}
