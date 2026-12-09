import {AccessError} from "./server";
import type {AppUser,PermissionKey} from "@/lib/dcb/types";

export function actionPermission(action: unknown): PermissionKey {
  if (action === "visits-assign" || action === "visit-proof") return "reps";
  if (action === "approve" || action === "reject" || action === "change" || action === "assign" || action === "reassign") return "approvals";
  if(action==="raise-case")return "approvals";
  if((action==="finance-review"||action==="request-opinion"))return "approvals";
  if (action === "stop") return "pricing";
  if (action === "measure" || action === "proof" || action === "retry" || action === "set-period") return "tasks";
  throw new AccessError(422, "الإجراء غير معروف.");
}
export function effectiveCycleRole(user:AppUser,key:PermissionKey,data:Record<string,unknown>){
  if(data.action==="raise-case")return user.role==="commercial"?"sales":null;
  return user.role==="finance"&&data.action==="finance-review"?"gm":user.role === "gm" && key !== "reps" ? "gm" :
      user.role === "finance" && data.action === "proof" && data.role === "finance" ? "finance" :
      user.role === "sales" && data.action === "proof" && data.role === "sales" ? "sales" :
      user.role === "commercial" && data.action === "change" ? "gm" :
      data.action === "set-period" && data.role === "sales" && user.role === "sales" ? "sales" :
      data.action === "set-period" && user.role === "commercial" && (data.role === "operations" || data.role === "marketing") ? data.role :
      user.role === "commercial" && key === "reps" ? "sales" :
      user.role === "commercial" && data.action === "proof" && ["sales", "operations", "marketing"].includes(String(data.role)) ? data.role : null;
}
