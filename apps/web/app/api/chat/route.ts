import { handleChat } from '@/lib/chat-handler';
import { accessTokenFromSession } from '@/lib/session-token';
import { agentCoreEndpoint, runtimeArn } from '@/lib/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  return handleChat(req, {
    getAccessToken: accessTokenFromSession,
    endpoint: agentCoreEndpoint(),
    runtimeArn: runtimeArn(),
  });
}
