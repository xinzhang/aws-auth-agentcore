import { auth, signIn, signOut, activeProviderId } from '@/auth';
import Chat from './chat';

export const dynamic = 'force-dynamic';

const LABEL: Record<string, string> = { cognito: 'Amazon Cognito', 'microsoft-entra-id': 'Microsoft Entra ID', mock: 'Mock OIDC (local test)' };

export default async function Home() {
  const session = await auth();
  return (
    <main>
      <h1>AgentCore inbound OAuth PoC</h1>
      <p>IdP: <b>{LABEL[activeProviderId]}</b> · Token 只在服务端（httpOnly 加密 cookie），浏览器拿不到。</p>
      {!session?.user ? (
        <form action={async () => { 'use server'; await signIn(activeProviderId, { redirectTo: '/' }); }}>
          <button type="submit" id="signin">Sign in with {LABEL[activeProviderId]}</button>
        </form>
      ) : (
        <>
          <p>Signed in as <b>{session.user.email ?? session.user.name}</b>
            {session.error && <span style={{ color: 'crimson' }}> (token refresh failed — please sign in again)</span>}</p>
          <form action={async () => { 'use server'; await signOut({ redirectTo: '/' }); }}>
            <button type="submit">Sign out</button>
          </form>
          <Chat />
        </>
      )}
    </main>
  );
}
