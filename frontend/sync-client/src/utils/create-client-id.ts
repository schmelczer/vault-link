import { v4 as uuid } from "uuid";

declare const __CURRENT_VERSION__: string;

export function createClientId(): string {
    const version =
        typeof __CURRENT_VERSION__ === "undefined"
            ? "development"
            : __CURRENT_VERSION__;
    const platform =
        typeof navigator !== "undefined"
            ? navigator.platform // eslint-disable-line @typescript-eslint/no-deprecated
            : typeof process !== "undefined"
              ? process.platform
              : "unknown";
    return `vault-link/${version} (${uuid()}; ${platform})`;
}
