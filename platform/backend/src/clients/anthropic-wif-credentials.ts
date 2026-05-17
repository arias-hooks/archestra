import { readFile } from "node:fs/promises";
import config from "@/config";

type CachedToken = {
  accessToken: string;
  expiresAtMs: number;
};

const REFRESH_SAFETY_WINDOW_MS = 120_000; // advisory refresh at expiry - 120s

let cachedToken: CachedToken | null = null;
let inFlightRefresh: Promise<string> | null = null;

export function isAnthropicWorkloadIdentityFederationEnabled(): boolean {
  const wif = config.llm.anthropic.workloadIdentityFederation;
  return Boolean(
    wif.federationRuleId &&
      wif.organizationId &&
      wif.serviceAccountId &&
      (wif.identityTokenFile || wif.identityToken),
  );
}

export function getAnthropicWorkloadIdentityFederationBearerTokenProvider(): () => Promise<string> {
  return async () => {
    const now = Date.now();
    if (cachedToken && cachedToken.expiresAtMs - now > REFRESH_SAFETY_WINDOW_MS) {
      return cachedToken.accessToken;
    }

    if (!inFlightRefresh) {
      inFlightRefresh = refreshToken().finally(() => {
        inFlightRefresh = null;
      });
    }

    return inFlightRefresh;
  };
}

async function refreshToken(): Promise<string> {
  const wif = config.llm.anthropic.workloadIdentityFederation;
  if (
    !wif.federationRuleId ||
    !wif.organizationId ||
    !wif.serviceAccountId ||
    (!wif.identityTokenFile && !wif.identityToken)
  ) {
    throw new Error(
      "Anthropic Workload Identity Federation is not configured (missing required ARCHESTRA_ANTHROPIC_* env vars)",
    );
  }

  const assertion = wif.identityToken
    ? wif.identityToken
    : await readFile(wif.identityTokenFile!, "utf8");

  const body: Record<string, string> = {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: assertion.trim(),
    federation_rule_id: wif.federationRuleId,
    organization_id: wif.organizationId,
    service_account_id: wif.serviceAccountId,
  };

  if (wif.workspaceId) {
    body.workspace_id = wif.workspaceId;
  }

  const url = `${config.llm.anthropic.baseUrl}/v1/oauth/token`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Anthropic WIF token exchange failed: ${response.status} ${errorText}`,
    );
  }

  const data = (await response.json()) as {
    access_token: string;
    token_type: string;
    expires_in: number;
    scope?: string;
  };

  if (!data.access_token || data.token_type !== "Bearer" || !data.expires_in) {
    throw new Error("Anthropic WIF token exchange returned an invalid response");
  }

  cachedToken = {
    accessToken: data.access_token,
    expiresAtMs: Date.now() + data.expires_in * 1000,
  };

  return cachedToken.accessToken;
}

