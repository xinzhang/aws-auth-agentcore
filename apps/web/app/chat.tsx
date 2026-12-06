'use client';
import { useRef, useState } from 'react';

type Identity = { authenticated: boolean; user: string; claims?: Record<string, unknown>; session_id?: string };

export default function Chat() {
  const [prompt, setPrompt] = useState('hello agent');
  const [answer, setAnswer] = useState('');
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sessionId = useRef<string | null>(null);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setAnswer(''); setIdentity(null); setError(null);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, sessionId: sessionId.current }),
      });
      if (!res.ok || !res.body) { setError(`${res.status}: ${await res.text()}`); return; }
      sessionId.current = res.headers.get('X-Session-Id') ?? sessionId.current;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const ev = JSON.parse(line.slice(5).trim());
            if (ev.type === 'chunk') setAnswer((a) => a + ev.text);
            if (ev.type === 'identity') setIdentity(ev);
          }
        }
      }
    } catch (err) { setError(String(err)); } finally { setBusy(false); }
  }

  return (
    <section>
      <form onSubmit={send} style={{ display: 'flex', gap: 8 }}>
        <input value={prompt} onChange={(e) => setPrompt(e.target.value)} style={{ flex: 1, padding: 8 }} />
        <button disabled={busy} type="submit">{busy ? '…' : 'Send'}</button>
      </form>
      {answer && <pre style={{ background: '#f4f4f4', padding: 12, whiteSpace: 'pre-wrap' }}>{answer}</pre>}
      {identity && (<><h3>Agent 看到的身份（来自已被 AgentCore 验证的 JWT）</h3>
        <pre style={{ background: '#eef6ff', padding: 12 }}>{JSON.stringify(identity, null, 2)}</pre></>)}
      {error && <pre style={{ color: 'crimson', whiteSpace: 'pre-wrap' }}>{error}</pre>}
    </section>
  );
}
