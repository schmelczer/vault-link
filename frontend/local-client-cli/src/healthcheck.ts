#!/usr/bin/env node

/**
 * Healthcheck script for Docker container
 * Checks if the sync client is connected to the server
 */

import * as fs from "fs";
import { HEALTH_CHECK_INTERVAL_MS } from "./health-interval";
import type { NetworkConnectionStatus } from "sync-client";

function isHealthStatus(value: unknown): value is NetworkConnectionStatus {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    return (
        "isSuccessful" in value &&
        typeof value.isSuccessful === "boolean" &&
        "isWebSocketConnected" in value &&
        typeof value.isWebSocketConnected === "boolean" &&
        "serverMessage" in value &&
        typeof value.serverMessage === "string"
    );
}

function main(): void {
    const healthFile = process.argv[2] ?? process.env.VAULTLINK_HEALTH;
    if (!healthFile) {
        console.error("Usage: healthcheck <path-to-health-file>");
        process.exit(1);
    }

    try {
        const age = Date.now() - fs.statSync(healthFile).mtimeMs;
        if (age > 2 * HEALTH_CHECK_INTERVAL_MS)
            throw new Error("Stale health status");

        // Read and parse health status
        const content = fs.readFileSync(healthFile, "utf-8");
        const parsed: unknown = JSON.parse(content);

        // Validate the parsed object using type guard
        if (!isHealthStatus(parsed)) {
            throw new Error("Invalid health status format");
        }

        const status = parsed;

        if (!status.isSuccessful || !status.isWebSocketConnected) {
            console.error("Not connected to server: " + status.serverMessage);
            process.exit(1);
        }

        console.log("Healthy: Connected to server");
        process.exit(0);
    } catch (error) {
        console.error(
            `Health check failed: ${error instanceof Error ? error.message : String(error)}`
        );
        process.exit(1);
    }
}

main();
