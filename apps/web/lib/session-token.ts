import { getToken } from 'next-auth/jwt';

/** Read the IdP access token from the encrypted Auth.js session cookie (server-side only). */
export async function accessTokenFromSession(req: Request): Promise<string | null> {
  const secureCookie = new URL(req.url).protocol === 'https:' || (process.env.AUTH_URL ?? '').startsWith('https://');
  const token = await getToken({ req, secret: process.env.AUTH_SECRET, secureCookie });
  if (!token?.accessToken || token.error) return null;
  if (token.expiresAt && Date.now() / 1000 > token.expiresAt) return null; // expired; page reload triggers refresh
  return token.accessToken as string;
}
