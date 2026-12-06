import NextAuth, { type NextAuthConfig } from 'next-auth';
import type { JWT } from 'next-auth/jwt';
import type { Provider } from 'next-auth/providers';
import Cognito from 'next-auth/providers/cognito';
import MicrosoftEntraID from 'next-auth/providers/microsoft-entra-id';
import { authProvider, type AuthProviderId } from './lib/config';

/*
 * Auth.js v5, server-side session strategy "jwt": the session (incl. the IdP
 * access token) is an ENCRYPTED JWE in an httpOnly cookie. The access token is
 * deliberately NOT copied into `session` (which is what the browser can read via
 * /api/auth/session); only server code reads it with getToken().
 */

declare module 'next-auth/jwt' {
  interface JWT {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number; // epoch seconds
    provider?: string;
    error?: 'RefreshTokenError';
  }
}
declare module 'next-auth' {
  interface Session { provider?: string; error?: 'RefreshTokenError' }
}

const ACTIVE: AuthProviderId = authProvider();

function buildProvider(id: AuthProviderId): Provider {
  switch (id) {
    case 'cognito':
      // Reads AUTH_COGNITO_ID / AUTH_COGNITO_SECRET / AUTH_COGNITO_ISSUER
      return Cognito;
    case 'microsoft-entra-id': {
      // Reads AUTH_MICROSOFT_ENTRA_ID_ID / _SECRET / _ISSUER (https://login.microsoftonline.com/<tenantId>/v2.0)
      // ENTRA_API_SCOPE (e.g. api://<appId>/access_as_user) makes Entra mint an access token whose
      // aud = our app id -> that is what the AgentCore runtime's allowedAudience checks.
      const apiScope = process.env.ENTRA_API_SCOPE;
      if (!apiScope) throw new Error('ENTRA_API_SCOPE is required, e.g. api://<appId>/access_as_user');
      return MicrosoftEntraID({
        authorization: { params: { scope: `openid profile email offline_access ${apiScope}` } },
        // Default profile() calls Microsoft Graph for the photo with the access token; ours is for OUR API, not Graph.
        profile: (p) => ({ id: p.sub, name: p.name, email: p.email ?? p.preferred_username }),
      });
    }
    case 'mock':
      // Local tests only (local-test/): generic OIDC against oauth2-mock-server.
      return {
        id: 'mock', name: 'Mock OIDC', type: 'oidc',
        issuer: process.env.MOCK_OIDC_ISSUER,
        clientId: process.env.MOCK_OIDC_CLIENT_ID,
        clientSecret: process.env.MOCK_OIDC_CLIENT_SECRET,
        checks: ['pkce', 'state'],
        authorization: { params: { scope: 'openid profile email' } },
      };
  }
}

/** Refresh the access token at the IdP token endpoint (discovered from the issuer). */
async function refreshAccessToken(token: JWT): Promise<JWT> {
  if (!token.refreshToken) return { ...token, error: 'RefreshTokenError' };
  try {
    const cfg = refreshConfig();
    const disco = await fetch(`${cfg.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`).then((r) => r.json());
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refreshToken });
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (ACTIVE === 'cognito') {
      headers.Authorization = 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
    } else {
      body.set('client_id', cfg.clientId);
      body.set('client_secret', cfg.clientSecret);
      if (cfg.scope) body.set('scope', cfg.scope);
    }
    const res = await fetch(disco.token_endpoint, { method: 'POST', headers, body });
    const t = await res.json();
    if (!res.ok) throw t;
    return {
      ...token,
      accessToken: t.access_token,
      expiresAt: Math.floor(Date.now() / 1000) + Number(t.expires_in ?? 3600),
      refreshToken: t.refresh_token ?? token.refreshToken, // Cognito does not rotate refresh tokens
      error: undefined,
    };
  } catch (e) {
    console.error('refresh failed', e);
    return { ...token, error: 'RefreshTokenError' };
  }
}

function refreshConfig() {
  const e = process.env;
  if (ACTIVE === 'cognito') return { issuer: e.AUTH_COGNITO_ISSUER!, clientId: e.AUTH_COGNITO_ID!, clientSecret: e.AUTH_COGNITO_SECRET! };
  if (ACTIVE === 'microsoft-entra-id') return {
    issuer: e.AUTH_MICROSOFT_ENTRA_ID_ISSUER!, clientId: e.AUTH_MICROSOFT_ENTRA_ID_ID!, clientSecret: e.AUTH_MICROSOFT_ENTRA_ID_SECRET!,
    scope: `openid profile email offline_access ${e.ENTRA_API_SCOPE}`,
  };
  return { issuer: e.MOCK_OIDC_ISSUER!, clientId: e.MOCK_OIDC_CLIENT_ID!, clientSecret: e.MOCK_OIDC_CLIENT_SECRET! };
}

export const authConfig = {
  providers: [buildProvider(ACTIVE)],
  session: { strategy: 'jwt', maxAge: 8 * 60 * 60 },
  trustHost: true, // local PoC (localhost); behind a real domain set AUTH_URL instead
  callbacks: {
    async jwt({ token, account }) {
      if (account) {
        // First sign-in: keep the ACCESS token (not the id token) — that is what AgentCore validates.
        return {
          ...token,
          accessToken: account.access_token,
          refreshToken: account.refresh_token,
          expiresAt: account.expires_at ?? Math.floor(Date.now() / 1000) + Number(account.expires_in ?? 3600),
          provider: account.provider,
        };
      }
      if (token.expiresAt && Date.now() / 1000 < token.expiresAt - 60) return token;
      return refreshAccessToken(token);
    },
    async session({ session, token }) {
      session.provider = token.provider;
      session.error = token.error;
      return session; // NOTE: no accessToken here on purpose
    },
  },
} satisfies NextAuthConfig;

export const { handlers, auth, signIn, signOut } = NextAuth(authConfig);
export const activeProviderId = ACTIVE;
