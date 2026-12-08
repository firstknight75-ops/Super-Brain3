import {activationDetails,updateActivation} from "@/lib/licensing/activation";
import { AccessError, managedAccounts, bodyOf, changePassword, ensureAccounts, failed, login, logout,
  principal,traceRequest,sessionUser,requirePrincipal, respond, restoreOwnPermissions, updateAccounts, updateProfile, pageVisibilityAccounts, updatePageVisibility,
  auditChainStatus, createAuditCheckpoint } from "@/lib/access/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ resource: string }> };

export async function GET(request: Request, { params }: Context) {
  try {
    traceRequest(request);
    const { resource } = await params;
    if (resource === "session") {
      ensureAccounts();
      return respond({user:sessionUser(principal(request))});
    }
    if (resource === "activation") return respond(activationDetails(requirePrincipal(request)));
    if (resource === "audit-verify") return respond(auditChainStatus(requirePrincipal(request)));
    if (resource === "page-visibility") return respond(pageVisibilityAccounts(requirePrincipal(request)));
    if (resource === "users") return respond(managedAccounts(requirePrincipal(request)));
    throw new AccessError(404, "المسار غير متاح.");
  } catch (error) { return failed(error); }
}
export async function POST(request: Request, { params }: Context) {
  try {
    traceRequest(request);
    const { resource } = await params;
    const data = await bodyOf(request);
    if (resource === "login") return await login(request, data);
    if (resource === "logout") return logout(request);
    if (resource === "password") return changePassword(request, data);
    if (resource === "permissions") return respond(restoreOwnPermissions(requirePrincipal(request)));
    if (resource === "activation") return respond(updateActivation(requirePrincipal(request),data));
    if (resource === "audit-checkpoint") return respond(createAuditCheckpoint(requirePrincipal(request)));
    if (resource === "profile") return respond(updateProfile(requirePrincipal(request),data));
    if (resource === "page-visibility") return respond(updatePageVisibility(requirePrincipal(request),data));
    if (resource === "users") return respond(updateAccounts(requirePrincipal(request), data));
    throw new AccessError(404, "المسار غير متاح.");
  } catch (error) { return failed(error); }
}
