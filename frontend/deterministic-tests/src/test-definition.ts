import type { AssertableState } from "./utils/assertable-state";
import type { RequestCheckpoint } from "../../test-support/network";

export interface ClientState {
    files: Map<string, string>;
    clientFiles: Map<string, string>[];
    manifests: Record<string, string>[];
    canonical: Record<string, string>;
    bytes: Map<string, Uint8Array>;
}

/** A scenario's independent, complete expected state. Keys survive moves;
 * a new key must receive a previously unseen UUID, including after deletion. */
export interface ExpectedDocument {
    key: string;
    path: string;
    conflict?: boolean;
    content: string | number[];
    alternatives?: (string | number[])[];
}

export type FilesystemEditorAction =
    | { type: "write"; path: string; content: string | number[] }
    | { type: "rename"; oldPath: string; newPath: string }
    | { type: "delete"; path: string };

export type TestStep =
    | { type: "drain-notifications"; client: number }
    | {
          type: "edit-at-filesystem-boundary";
          client: number;
          label: string;
          action: FilesystemEditorAction;
      }
    | { type: "wait-for-filesystem-edit"; client: number }
    | { type: "seed-server"; documents: ExpectedDocument[] }
    | { type: "seed-local"; client: number; documents: ExpectedDocument[] }
    | {
          type: "atomic-save";
          client: number;
          path: string;
          temporary: string;
          content: string | number[];
      }
    | {
          type: "assert-local-files";
          client: number;
          expected: ExpectedDocument[];
      }
    | { type: "assert-server-documents"; expected: ExpectedDocument[] }
    | { type: "watch-uploads" | "assert-no-uploads"; client: number }
    | { type: "assert-no-document-uploads"; client: number; key: string }
    | { type: "remember-allocated-identity"; key: string; path: string }
    | { type: "reset-client"; client: number; mode: "soft" | "hard" }
    | { type: "reset-server"; mode: "soft" | "hard" }
    | { type: "create"; client: number; path: string; content: string }
    | { type: "update"; client: number; path: string; content: string }
    | { type: "rename"; client: number; oldPath: string; newPath: string }
    | {
          type: "rename-next-write";
          client: number;
          oldPath: string;
          newPath: string;
      }
    | { type: "delete"; client: number; path: string }
    | { type: "sync"; client?: number }
    | { type: "disable-sync"; client: number }
    | { type: "enable-sync"; client: number; wait?: boolean }
    | ({ type: "hold-request"; client: number } & RequestCheckpoint)
    | { type: "wait-for-request" | "release-request"; client: number }
    | {
          type: "remember-local-identity";
          client: number;
          path: string;
          key: string;
      }
    | {
          type: "set-settings";
          client: number;
          settings: Partial<import("sync-client").SyncSettings>;
      }
    | {
          type: "crash-client";
          client: number;
          at: Pick<
              import("./crash-worker").CrashWorkerInput,
              "stopAt" | "stopAtBoundary"
          >;
          powerLoss?: boolean;
      }
    | { type: "restart-client"; client: number }
    | {
          type: "crash-recovery";
          client: number;
          at: Pick<
              import("./crash-worker").CrashWorkerInput,
              "stopAt" | "stopAtBoundary"
          >;
          loadFailures?: number;
      }
    | { type: "fail-save"; client: number; point: "before" | "durable" }
    | { type: "wait-for-save-failure"; client: number }
    | {
          type: "assert-response";
          client: number;
          kind: "create" | "content" | "manifest";
          responseType: string;
          count?: number;
          sinceCheckpoint?: boolean;
      }
    | { type: "pause-server" }
    | { type: "resume-server" }
    | {
          type: "resume-server-until-history-then-pause";
          client: number;
          syncType: "CREATE" | "UPDATE" | "DELETE";
          path: string;
      }
    | { type: "barrier" }
    | { type: "assert-consistent"; verify?: (state: AssertableState) => void }
    | { type: "pause-websocket"; client: number }
    | { type: "resume-websocket"; client: number }
    | {
          type:
              | "pause-observation"
              | "resume-observation"
              | "wait-for-observation";
          client: number;
      }
    | { type: "drop-next-create-response"; client: number }
    | { type: "wait-for-dropped-create-response"; client: number }
    | { type: "sleep"; ms: number }
    | { type: "reset"; client: number }
    | { type: "create-bytes"; client: number; path: string; bytes: number[] }
    | {
          type: "drop-response";
          client: number;
          kind: "create" | "content" | "manifest";
          point?: "before" | "after";
          count?: number;
      }
    | { type: "wait-for-response-drop"; client: number }
    | { type: "delay-notifications" | "flush-notifications"; client: number }
    | {
          type: "remember-identity" | "assert-identity";
          path: string;
          key: string;
      }
    | {
          type: "assert-files";
          expected: Record<string, string>;
          absent?: string[];
          count?: number;
      }
    | { type: "assert-markers"; markers: string[]; removed?: string[] }
    | { type: "assert-documents"; expected: ExpectedDocument[] }
    | { type: "crash-server" }
    | { type: "restart-server" };

export interface TestDefinition {
    description?: string;
    clients: number;
    filesystem?: "memory" | "node";
    runtime?: "inline" | "worker";
    steps: TestStep[];
}

export interface TestResult {
    success: boolean;
    error?: string;
    duration?: number;
    diagnostics?: unknown;
    coverage?: Record<string, number>;
    schedule?: {
        client: number;
        events: { type: string; detail: unknown }[];
    }[];
}
