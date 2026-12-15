import type { Channel } from "./latency.ts";
import type { CursorSpan, SyncSettings } from "sync-client";
import type { DocumentUpdateResponse } from "../../frontend/sync-client/src/services/types/DocumentUpdateResponse.ts";
import type { PutDocument } from "../../frontend/sync-client/src/services/types/PutDocument.ts";
import type { VaultSnapshot } from "../../frontend/sync-client/src/services/types/VaultSnapshot.ts";

export type FileBytes = string | { base64: string };
export type Fault =
    | "hold"
    | "defer"
    | "duplicate"
    | "drop"
    | { error: string }
    | { status: number; headers?: Record<string, string>; body?: string };
export type Settings = Partial<Omit<SyncSettings, "remoteUri" | "token">> & {
    credential?: "valid" | "invalid";
};
type Cursors = Record<string, CursorSpan[]>;

export type ClientAction =
    | [
          "start" | "pause" | "resume" | "reset" | "reload" | "idle",
          actor: string
      ]
    | ["notify", actor: string, path: string, oldPath?: string]
    | ["settings", actor: string, change: Settings]
    | ["tick", actor: string, milliseconds: number]
    | ["cursor", actor: string, positions: Cursors]
    | ["network", actor: string, state: "online" | "offline"];

export type SchedulePoint = [
    actor: string,
    boundary: string,
    observed?: string
];
export type PowerProfile = "discard" | "sector-prefix";

export type Step =
    | ClientAction
    | ["powerloss" | "flush" | "freeze", target: string]
    | ["schedule", mode: "record" | "replay", points: SchedulePoint[]]
    | ["watch", actor: string, discovery: "automatic" | "manual"]
    | ["drain"]
    | ["write" | "atomic", actor: string, path: string, data: FileBytes]
    | ["edit", actor: string, path: string, from: string, to: string]
    | ["move", actor: string, from: string, to: string, replace?: "replace"]
    | [
          "competing-move",
          actor: string,
          from: string,
          to: string,
          winningPath: string
      ]
    | ["remove" | "mkdir" | "rmdir", actor: string, path: string]
    | ["kill" | "observe" | "report" | "disconnect", actor: string]
    | ["message", actor: string, payload: Record<string, unknown>]
    | [
          "arm",
          actor: string,
          tag: string,
          pattern: string,
          effect: Fault,
          occurrence?: number
      ]
    | [
          "hit" | "release" | "backup" | "prepared" | "server-prepared",
          name: string
      ]
    | ["restore", name: string, mode?: "branch"]
    | ["server", action: "kill" | "start"]
    | ["storage", action: "full" | "free"]
    | ["settle", actors?: string[]]
    | ["quiet"]
    | ["events" | "delta" | "elapse", count: number]
    | ["begin", tag: string, action: ClientAction]
    | ["end", tag: string, errorSubstring?: string]
    | ["parallel", actions: ClientAction[]]
    | ["retain", data: FileBytes]
    | ["retain", path: string, data: FileBytes]
    | ["disk", actor: string, tree: Record<string, FileBytes | null>]
    | ["expect", path: string, data: FileBytes];

export interface Scenario {
    version: 1;
    powerProfile?: PowerProfile;
    latency?: "wan";
    idSeed?: number;
    steps: Step[];
}

export type WorkerCommand =
    | [
          "start",
          root: string,
          metadata: string,
          base: string,
          token: string,
          latency?: "wan"
      ]
    | ["arm", tag: string, pattern: string, effect: Fault, nth: number]
    | ["freeze"]
    | ["tick", number]
    | ["gates", [tag: string, boundary: string][]]
    | ["diagnose"]
    | ["idle" | "close" | "observe" | "reset" | "disconnect"]
    | ["settings", Settings]
    | ["cursor", Cursors]
    | ["notify", string, string?]
    | ["message", Record<string, unknown>]
    | ["network", boolean]
    | ["continue", string];

// The oracle captures a copy of the raw request body for byte comparisons.
export type CapturedWrite = PutDocument & { content?: string };

export interface AcceptedWrite {
    documentId: string;
    request: CapturedWrite;
    ack: Exclude<DocumentUpdateResponse, { type: "Conflict" }>;
}
export const eventId = ({ ack }: AcceptedWrite): number =>
    ack.type === "Accepted" ? ack.document.version : ack.vaultUpdateId;
export interface RejectedWrite {
    documentId: string;
    request: CapturedWrite;
    status: number;
    conflictHead?: number;
}
type Delay = { channel: Channel; ordinal: number; ms: number };
export type WorkerEvent =
    | { delay: Delay }
    | RejectedWrite
    | AcceptedWrite
    | { hit: string; label: string; observed?: string; requestId?: string }
    | { delivered: string }
    | { violation: string };
export interface Diagnostics {
    failures: string[];
    counts: Record<string, number>;
}
export type WorkerReply =
    | WorkerEvent
    | { id: number; result?: Diagnostics | void; error?: string };
export interface Ledger {
    acks: Map<string, AcceptedWrite>;
    snapshot?: VaultSnapshot;
    renameConflicts?: { id: string; head: number }[];
}
export type Observation =
    | { actor: string; delay: Delay }
    | { step: number; cmd: Step }
    | { settled: number }
    | { actor: string; rejected: string; status: number; conflictHead?: number }
    | { serverPrepared: string; requestId: string }
    | { prepared: string; requestId: string }
    | {
          scheduleStep: number;
          granted: number;
          point: SchedulePoint;
          label: string;
      }
    | { actor: string; hit: string; label: string }
    | { actor: string; accepted: string; version: number }
    | ({ actor: string } & Diagnostics);

export function errorOf(cause: unknown): Error {
    return cause instanceof Error ? cause : new Error(String(cause));
}
