import type { HarnessDescriptor } from "@kuro/core";
import type { ControlSessionAuth } from "../kernel/auth.ts";
import type { EventLog } from "../kernel/eventLog.ts";
import type { ProjectStore } from "../workspace/projectStore.ts";
import type { CheckpointService } from "../workspace/checkpointService.ts";
import type { ThreadStore } from "../runtime/threadStore.ts";
import type { TurnRunner } from "../runtime/turnRunner.ts";
import type { PermissionGateService } from "../runtime/permissionGate.ts";
import type { ControlMcpServer, ControlSurface } from "./mcp/server.ts";

/**
 * What every transport route is allowed to reach (`control-plane.md` §4).
 *
 * The transport layer holds NO business state: it validates a body, calls one
 * runtime method, and serializes the answer. This interface is the whole surface
 * it may touch, so a route can never grow its own copy of the domain logic.
 */
export interface TransportDeps {
  stateDbPath: string;
  /** The human control token; high-risk writes require it. */
  controlToken: string;
  allowedOrigins: readonly string[];
  descriptors: readonly HarnessDescriptor[];
  eventLog: EventLog;
  auth: ControlSessionAuth;
  projects: ProjectStore;
  threads: ThreadStore;
  checkpoints: CheckpointService;
  permissions: PermissionGateService;
  turnRunner: TurnRunner;
  mcp: ControlMcpServer;
  surface: ControlSurface;
}
