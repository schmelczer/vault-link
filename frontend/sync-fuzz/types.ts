import type { Channel } from "./latency.ts";
import type {
    CursorSpan,
    SyncSettings,
    RemoteClientCursors
} from "sync-client";
import type { DocumentUpdateResponse } from "../sync-client/src/services/types/DocumentUpdateResponse.ts";
import type { PutDocument } from "../sync-client/src/services/types/PutDocument.ts";
import type { UploadStatus } from "../sync-client/src/services/types/UploadStatus.ts";
import type { VaultSnapshot } from "../sync-client/src/services/types/VaultSnapshot.ts";

type FileBytes = string | { base64: string };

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

export type Status =
    | "pending"
    | "UP_TO_DATE"
    | "BLOCKED"
    | "SYNCING_IS_DISABLED";

export type Presence = [number, number] | "absent" | "stale";

export type Step =
    | ClientAction
    | ["powerloss" | "flush" | "freeze", target: string]
    | ["schedule", mode: "record" | "replay", points: SchedulePoint[]]
    | ["watch", actor: string, discovery: "automatic" | "manual" | "native"]
    | ["watched", actor: string, path: string]
    | ["compat", actor: string]
    | ["drain"]
    | ["monitor"]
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
    | ["retain", path: string, data: FileBytes]
    | ["discard-sibling", actor: string, source: string, data: FileBytes]
    | ["protect", actor: string, path: string]
    | ["checkpoint", actor: string]
    | ["status", actor: string, path: string, status: Status]
    | ["presence", actor: string, path: string, expected: Presence]
    | ["allow", path: string, data: FileBytes, authors?: string[]]
    | ["displaced", path: string, occupied: string]
    | ["revisions", path: string, sequences: FileBytes[][]]
    | ["disk", actor: string, tree: Record<string, FileBytes | null>]
    | ["expect", path: string, data: FileBytes];

export interface Scenario {
    version: 1;
    cli?: string[];
    chunkBytes?: number;
    audit?: boolean;
    dispute?: import("./contested.ts").Dispute;
    first?: "A" | "B";
    reference?: string;
    referenceOrder?: string;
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
          latency?: "wan" | undefined,
          adapter?: { streaming: boolean; settings: Settings },
          chunkBytes?: number | undefined,
          audit?: boolean | undefined
      ]
    | ["verified", ticket: number]
    | ["watch", native: boolean]
    | ["watched", path: string]
    | ["compat"]
    | ["arm", tag: string, pattern: string, effect: Fault, nth: number]
    | ["freeze"]
    | ["tick", number]
    | ["gates", [tag: string, boundary: string][]]
    | ["diagnose", path?: string]
    | ["idle" | "close" | "observe" | "reset" | "disconnect"]
    | ["settings", Settings]
    | ["cursor", Cursors]
    | ["notify", string, string?]
    | ["message", Record<string, unknown>]
    | ["network", boolean]
    | ["continue", string];

export type CapturedWrite = PutDocument & { hash?: string };

export interface Attempt {
    // The driver knows which worker sent a request, even across device resets.
    actor?: string;
    // The last user change known to the driver at the first dispatch.
    authoredThrough?: number;
    documentId: string;
    request: CapturedWrite;
}

interface StatusRead {
    documentId: string;
    requestId: string;
    through: number;
    result: UploadStatus;
}

interface Conflict {
    path: string;
    since: number;
    through: number;
    winner: string;
    candidates: Set<string>;
}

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

export interface SnapshotRead {
    seenHead: number;
    reset: boolean;
    tag: string;
    manifest?: string;
    base?: string;
    cached?: string;
    floor: number;
}

export type Delivery =
    | SnapshotRead
    | {
          download: {
              id: string;
              version: number;
              path?: string;
              hash: string;
          };
      };

export type WorkerEvent =
    | { mutation: boolean }
    | { audit: number; boundary: string }
    | Delivery
    | { sessionDevice: string }
    | { deliveredTag: string }
    | { delay: Delay }
    | { sent: Attempt }
    | { statusRead: StatusRead }
    | RejectedWrite
    | AcceptedWrite
    | { hit: string; label: string; observed?: string; upload?: Attempt }
    | { delivered: string }
    | { violation: string };

export interface Diagnostics {
    failures: string[];
    counts: Record<string, number>;
    status?: string;
    cursors?: RemoteClientCursors[];
}

export type WorkerReply =
    | WorkerEvent
    | { id: number; result?: Diagnostics | void; error?: string };

export interface Ledger {
    reads?: (Delivery & { actor: string })[];
    names?: import("./namespace.ts").NameWindow[];
    acks: Map<string, AcceptedWrite>;
    attempts?: Map<string, Attempt[]>;
    statusReads?: StatusRead[];
    conflicts?: Conflict[];
    orderedSaves?: {
        path: string;
        since: number;
        through: number;
        writers: Map<string, string[]>;
        moved: boolean;
        merges?: Map<string, Map<string, string>>;
    }[];
    revisions?: {
        path: string;
        since: number;
        through?: number;
        sequences: string[][];
    }[];
    snapshot?: VaultSnapshot;
    retryConflicts?: { id: string; head: number }[];
}

export type Observation =
    | ({ actor: string } & Delivery)
    | { transition: string; actor: string }
    | { branch: string; verifiedHead: number }
    | { lineage: ReturnType<typeof import("./differential.ts").lineage> }
    | { protected: string; actor: string; location: string }
    | {
          checked: "presence" | "status" | "checkpoint";
          actor: string;
          path?: string;
      }
    | { actor: string; delay: Delay }
    | { actor: string; sent: Attempt }
    | { actor: string; statusRead: StatusRead }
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
