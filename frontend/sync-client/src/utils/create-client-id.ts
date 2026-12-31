import { parseDeviceId, type DeviceId } from "../domain";
import packageJson from "../../package.json";

export function createClientId(): DeviceId {
    const platform =
        typeof navigator !== "undefined"
            ? navigator.platform
            : typeof process !== "undefined"
              ? process.platform
              : "unknown";

    return parseDeviceId(
        `vault-link/${packageJson.version} (${crypto.randomUUID()}; ${platform})`
    );
}
