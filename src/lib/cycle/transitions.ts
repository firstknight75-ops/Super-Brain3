import type { Case, Role, Stage } from "./domain";
import { terminal } from "./domain";

export type CaseAction =
  | "raise-case" | "request-opinion" | "finance-review" | "approve" | "reject"
  | "change" | "assign" | "reassign" | "proof" | "measure" | "retry" | "stop" | "set-period";

export type RejectionReason =
  "wrong-stage" | "wrong-role" | "guard-failed" | "version-conflict";

export class TransitionRejection extends Error {
  public status: number;
  constructor(
    public details: { caseId: string; actor: string; action: string; fromStage: Stage; reason: RejectionReason },
    status: number,
    message: string,
  ) {
    super(message);
    this.status = status;
  }
}

export type Transition = {
  action: CaseAction;
  from: Stage | "*";
  to: Stage;
  roles: (role: string, accountId: string, c: Case) => boolean;
};

export const TRANSITIONS: Transition[] = [
  { action:"raise-case",from:"*",to:"proposed",roles:r=>r==="sales" },
  { action: "approve", from: "proposed", to: "approved", roles: (r) => r === "gm" },
  { action: "reject", from: "proposed", to: "rejected", roles: (r) => r === "gm" },
  { action: "change", from: "proposed", to: "proposed", roles: (r) => r === "gm" },
  { action: "request-opinion", from: "proposed", to: "proposed", roles: (r) => r === "gm" },
  { action: "finance-review", from: "proposed", to: "proposed", roles: (r) => r === "gm" },
  { action: "assign", from: "approved", to: "assigned", roles: (r) => r === "gm" },
  // Reassigning an active task keeps the case in execution; the new deadline
  // and owner replace the old ones and a new notice follows the new account.
  { action: "assign", from: "assigned", to: "assigned", roles: (r) => r === "gm" },
  { action: "proof", from: "assigned", to: "assigned",
    roles: (r, accountId, c) => {
      if (r !== "sales") return c.tasks.some((t) => t.role === r && (!t.ownerId || t.ownerId === accountId));
      if (process.env.SEZAR_COMMERCIAL === "1") {
        const task = c.tasks.find((t) => t.role === "sales");
        return !!task && (!task.ownerId || task.ownerId === accountId);
      }
      return true;
    } },
  { action: "measure", from: "impact", to: "impact", roles: (r) => r === "gm" },
  { action: "retry", from: "impact", to: "approved", roles: (r) => r === "gm" },
  { action: "stop", from: "assigned", to: "rejected", roles: (r) => r === "gm" },
  { action: "stop", from: "impact", to: "rejected", roles: (r) => r === "gm" },
  { action: "set-period", from: "*", to: "assigned",
    roles: (r, accountId, c) => r === "gm" || c.tasks.some((t) => t.ownerId === accountId) },
];

export function findTransition(action: string, stage: Stage): Transition | undefined {
  return TRANSITIONS.find((t) => t.action === action && (t.from === "*" || t.from === stage));
}

export function isTerminal(stage: Stage): boolean {
  return terminal({ stage } as Case);
}
