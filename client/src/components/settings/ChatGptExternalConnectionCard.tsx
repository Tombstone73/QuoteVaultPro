import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, apiRequest } from "@/lib/queryClient";
import { CHATGPT_V3_PILOT_ROOT } from "@shared/chatGptOAuthHandoff";
import { expectedApiOriginForWebHost, PRODUCTION_API_ORIGIN } from "@shared/deploymentOrigins";

const ROOT = "/api/ai/connections/chatgpt";
type Status = { providerConfigured: boolean; authorizationGranted: boolean; pluginInstallation: "unknown";
  scope?: string; resource?: string; csrfToken?: string };
type Consent = { clientName: string; organizationName: string; scopes: string[]; resource: string; csrfToken: string };

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((body as { error?: string }).error ?? "Connection request failed");
  return (body as { data: T }).data;
}

export function ChatGptExternalConnectionCard() {
  const [params, setParams] = useSearchParams();
  const pilotChallenge = params.get("chatgpt_v3_consent");
  const challenge = pilotChallenge ?? params.get("chatgpt_consent");
  const consentRoot = pilotChallenge ? CHATGPT_V3_PILOT_ROOT : ROOT;
  const isMain = expectedApiOriginForWebHost(window.location.hostname) === PRODUCTION_API_ORIGIN;
  const providerLabel = isMain ? 'production OAuth provider' : 'DEV OAuth provider';
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: [ROOT, "status"], queryFn: async (): Promise<Status> => {
    const response = await apiFetch(`${ROOT}/status`, { headers: { Accept: "application/json" } });
    if (response.status === 404) return { providerConfigured: false, authorizationGranted: false, pluginInstallation: "unknown" };
    return readJson<Status>(response);
  } });
  const consent = useQuery({ queryKey: [consentRoot, "consent", challenge], enabled: !!challenge,
    queryFn: async (): Promise<Consent> => readJson<Consent>(await apiFetch(`${consentRoot}/oauth/consent?consent_challenge=${encodeURIComponent(challenge!)}`,
      { headers: { Accept: "application/json" } })) });
  const decide = useMutation({ mutationFn: async (approve: boolean) => {
    const response = await apiRequest("POST", `${consentRoot}/oauth/consent`, { consentChallenge: challenge, approve },
      { headers: { "X-Chatgpt-Consent-Csrf": consent.data!.csrfToken } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error((body as { error?: string }).error ?? "Consent could not be completed");
    const redirectTo = (body as { redirectTo: string }).redirectTo;
    window.location.assign(redirectTo);
  }, onError: (error: Error) => toast({ title: "ChatGPT authorization failed", description: error.message, variant: "destructive" }) });
  const revoke = useMutation({ mutationFn: async () => {
    await readJson(await apiRequest("POST", `${ROOT}/revoke`, {},
      { headers: { "X-Chatgpt-Revoke-Csrf": status.data!.csrfToken! } }));
  }, onSuccess: () => { void queryClient.invalidateQueries({ queryKey: [ROOT, "status"] });
    toast({ title: "ChatGPT authorization revoked" }); },
  onError: (error: Error) => toast({ title: "Revocation failed", description: error.message, variant: "destructive" }) });

  const clearConsent = () => { params.delete(pilotChallenge ? "chatgpt_v3_consent" : "chatgpt_consent"); setParams(params, { replace: true }); };
  return <div className="space-y-4">
    {challenge ? <Card>
      <CardHeader><CardTitle className="text-base">Approve ChatGPT access</CardTitle></CardHeader>
      <CardContent className="space-y-3 text-sm">
        {consent.isLoading ? <p>Loading authorization request...</p> : null}
        {consent.isError ? <p role="alert">The authorization request could not be verified. Return to ChatGPT and try again.</p> : null}
        {consent.data ? <>
          <p>{consent.data.clientName} requests {consent.data.scopes.includes("business:read") ? "read-only access to your organization's business information" : "read-only access to bug reports"} for <strong>{consent.data.organizationName}</strong>.</p>
          <p className="text-muted-foreground">PH checks your current organization role each time the tool runs. Screenshots are not shared.</p>
          <p>Requested scopes: {consent.data.scopes.join(", ")}</p>
          <div className="flex gap-2">
            <Button disabled={decide.isPending} onClick={() => decide.mutate(true)}>{decide.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}Approve access</Button>
            <Button variant="outline" disabled={decide.isPending} onClick={() => decide.mutate(false)}>Deny</Button>
          </div>
        </> : null}
        <Button variant="ghost" onClick={clearConsent}>Return to AI Settings</Button>
      </CardContent>
    </Card> : null}

    <Card>
      <CardHeader><CardTitle className="flex items-center gap-2 text-base"><ShieldCheck className="h-4 w-4" />External Connections <span className="font-normal">/ ChatGPT</span></CardTitle></CardHeader>
      <CardContent className="space-y-4 text-sm">
        {status.isLoading ? <p>Checking authorization...</p> : null}
        {status.isError ? <p role="alert">Authorization status is unavailable. No connection state can be confirmed.</p> : null}
        {status.data ? <>
          <div className="flex flex-wrap gap-2">
            <Badge variant={status.data.authorizationGranted ? "default" : "secondary"}>
              {status.data.providerConfigured ? status.data.authorizationGranted ? "PH authorization granted" : "PH authorization not granted" : "OAuth provider not configured"}
            </Badge>
            <Badge variant="outline">ChatGPT installation: unverified</Badge>
          </div>
          <p>Access is read-only within your current organization and limited by the scopes you approve. Your owner/admin permission is checked on every request.</p>
          {status.data.providerConfigured && status.data.resource ? <>
            <p>To connect: add a custom MCP server in ChatGPT using <code className="break-all">{status.data.resource}</code>, choose OAuth, then approve the request here with your PH login.</p>
            <p className="text-muted-foreground">Use the exact redirect URI shown by ChatGPT when the {providerLabel} is configured. PH cannot verify whether the plugin is installed in ChatGPT.</p>
          </> : <p className="text-muted-foreground">Connection setup is unavailable until the {providerLabel} is configured.</p>}
          {status.data.authorizationGranted ? <Button variant="outline" disabled={revoke.isPending || !status.data.csrfToken}
            onClick={() => revoke.mutate()}>{revoke.isPending ? "Revoking..." : "Revoke ChatGPT authorization"}</Button> : null}
        </> : null}
        <a className="inline-flex items-center gap-1 text-muted-foreground underline" href="https://help.openai.com/" target="_blank" rel="noreferrer">ChatGPT help <ExternalLink className="h-3 w-3" /></a>
      </CardContent>
    </Card>
  </div>;
}
