import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { OwnerOAuthProvider } from '../src/auth/provider.js';
import { redirectPage } from '../src/auth/pages.js';
import { openDb, type Db } from '../src/store/db.js';
import { testConfig } from './helpers.js';

function setup(mode: 'readonly' | 'readwrite' = 'readwrite', db: Db = openDb(':memory:')) {
  const config = testConfig({
    TRANSPORT: 'http',
    PUBLIC_URL: 'https://mcp.example.com',
    ADMIN_PASSWORD: 'correct-horse-battery',
    GOOGLE_OWNER_EMAIL: 'owner@example.com',
    ACCESS_MODE: mode,
    MCP_API_KEYS: 'ci=abcdefghijklmnopqrstuvwxyz0123:read',
  });
  const provider = new OwnerOAuthProvider(config, db);
  const client = provider.clientsStore.registerClient({
    client_id: 'client-1',
    client_name: 'Claude',
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    token_endpoint_auth_method: 'none',
  } as OAuthClientInformationFull);
  return { provider, client, db };
}

function fakeRes() {
  const res = {
    body: '',
    status: () => res,
    set: () => res,
    send: (b: string) => ((res.body = b), res),
  };
  return res as unknown as Response & { body: string };
}

async function startAuth(
  provider: OwnerOAuthProvider,
  client: OAuthClientInformationFull,
  scopes: string[] = [],
  resource?: string,
) {
  const res = fakeRes();
  const verifier = 'v'.repeat(50);
  const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
  await provider.authorize(
    client,
    {
      scopes,
      codeChallenge,
      redirectUri: client.redirect_uris[0]!.toString(),
      state: 's1',
      resource: resource ? new URL(resource) : undefined,
    },
    res,
  );
  const requestId = /name="request_id" value="([^"]+)"/.exec(res.body)![1]!;
  return { requestId, html: res.body, codeChallenge };
}

describe('OwnerOAuthProvider', () => {
  it('rejects non-https redirect URIs at registration', () => {
    const { provider } = setup();
    expect(() =>
      provider.clientsStore.registerClient({
        client_id: 'x',
        redirect_uris: ['http://evil.com/cb'],
      } as unknown as OAuthClientInformationFull),
    ).toThrow(/https/);
  });

  it('issues read-only tokens unless the owner ticks write', async () => {
    const { provider, client } = setup();
    const { requestId, codeChallenge, html } = await startAuth(provider, client);
    expect(html).toContain('Make changes (write)');

    const wrong = provider.handleConsent(
      { request_id: requestId, password: 'nope', decision: 'approve' },
      '1.1.1.1',
    );
    expect(wrong.kind).toBe('page');

    const ok = provider.handleConsent(
      { request_id: requestId, password: 'correct-horse-battery', decision: 'approve' },
      '1.1.1.1',
    );
    expect(ok.kind).toBe('redirect');
    const location = new URL((ok as { location: string }).location);
    expect(location.searchParams.get('state')).toBe('s1');
    const code = location.searchParams.get('code')!;

    expect(await provider.challengeForAuthorizationCode(client, code)).toBe(codeChallenge);
    const tokens = await provider.exchangeAuthorizationCode(client, code);
    expect(tokens.scope).toBe('mcp:read');
    await expect(provider.exchangeAuthorizationCode(client, code)).rejects.toThrow(/Invalid/);

    const info = await provider.verifyAccessToken(tokens.access_token);
    expect(info.scopes).toEqual(['mcp:read']);
    // No resource parameter was sent, so the token is not tied to one MCP endpoint.
    expect(info.resource).toBeUndefined();

    const refreshed = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
    expect(refreshed.access_token).not.toBe(tokens.access_token);
    await expect(
      provider.exchangeRefreshToken(client, refreshed.refresh_token!, ['mcp:read', 'mcp:write']),
    ).rejects.toThrow(/exceed/);
  });

  describe('refresh token rotation grace (regression: connector drops as "disconnected")', () => {
    afterEach(() => vi.useRealTimers());

    async function connect(env: Record<string, string> = {}) {
      const ctx = setup();
      if (env.REFRESH_TOKEN_GRACE_SECONDS !== undefined) {
        ctx.provider['config'].refreshTokenGraceSeconds = Number(env.REFRESH_TOKEN_GRACE_SECONDS);
      }
      const { requestId } = await startAuth(ctx.provider, ctx.client);
      const ok = provider_approve(ctx.provider, requestId);
      const code = new URL(ok).searchParams.get('code')!;
      const tokens = await ctx.provider.exchangeAuthorizationCode(ctx.client, code);
      return { ...ctx, tokens };
    }
    const provider_approve = (provider: OwnerOAuthProvider, requestId: string) =>
      (
        provider.handleConsent(
          { request_id: requestId, password: 'correct-horse-battery', decision: 'approve' },
          'ip',
        ) as { location: string }
      ).location;

    it('lets a retried or parallel refresh with the just-rotated token still succeed', async () => {
      const { provider, client, tokens } = await connect();
      const [a, b] = await Promise.all([
        provider.exchangeRefreshToken(client, tokens.refresh_token!),
        provider.exchangeRefreshToken(client, tokens.refresh_token!),
      ]);
      // Both callers get a working pair, whichever one the client ends up keeping.
      for (const t of [a, b]) {
        expect((await provider.verifyAccessToken(t.access_token)).scopes).toEqual(['mcp:read']);
        await expect(
          provider.exchangeRefreshToken(client, t.refresh_token!),
        ).resolves.toBeDefined();
      }
    });

    it('stops accepting the old refresh token once the grace period is over', async () => {
      vi.useFakeTimers();
      const { provider, client, tokens } = await connect();
      await provider.exchangeRefreshToken(client, tokens.refresh_token!);
      vi.advanceTimersByTime(3600 * 1000 + 1000);
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
        /Invalid/,
      );
    });

    it('does not extend the grace period when the old token is replayed', async () => {
      vi.useFakeTimers();
      const { provider, client, tokens } = await connect();
      await provider.exchangeRefreshToken(client, tokens.refresh_token!);
      vi.advanceTimersByTime(40 * 60 * 1000);
      await provider.exchangeRefreshToken(client, tokens.refresh_token!); // replay at 40 min
      vi.advanceTimersByTime(21 * 60 * 1000); // 61 min after the first rotation
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
        /Invalid/,
      );
    });

    it('keeps strict single-use rotation when the grace period is 0', async () => {
      const { provider, client, tokens } = await connect({ REFRESH_TOKEN_GRACE_SECONDS: '0' });
      await provider.exchangeRefreshToken(client, tokens.refresh_token!);
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
        /Invalid/,
      );
    });

    it('never outlives the refresh token lifetime', async () => {
      vi.useFakeTimers();
      const { provider, client, tokens, db } = await connect();
      db.prepare("UPDATE tokens SET expires_at = ? WHERE kind = 'refresh'").run(
        Date.now() + 60 * 1000,
      );
      await provider.exchangeRefreshToken(client, tokens.refresh_token!);
      vi.advanceTimersByTime(2 * 60 * 1000);
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
        /Invalid/,
      );
    });
  });

  it('grants write when ticked on a read-write server, never on a read-only one', async () => {
    for (const [mode, expected] of [
      ['readwrite', 'mcp:read mcp:write'],
      ['readonly', 'mcp:read'],
    ] as const) {
      const { provider, client } = setup(mode);
      const { requestId, html } = await startAuth(provider, client, ['mcp:read', 'mcp:write']);
      expect(html.includes('Make changes (write)')).toBe(mode === 'readwrite');
      const ok = provider.handleConsent(
        {
          request_id: requestId,
          password: 'correct-horse-battery',
          decision: 'approve',
          scope_write: '1',
        },
        'ip',
      );
      const code = new URL((ok as { location: string }).location).searchParams.get('code')!;
      expect((await provider.exchangeAuthorizationCode(client, code)).scope).toBe(expected);
    }
  });

  it('redirects with access_denied when the owner denies', async () => {
    const { provider, client } = setup();
    const { requestId } = await startAuth(provider, client);
    const out = provider.handleConsent({ request_id: requestId, decision: 'deny' }, 'ip');
    expect((out as { location: string }).location).toContain('error=access_denied');
  });

  it('rejects foreign resources and unknown scopes', async () => {
    const { provider, client } = setup();
    await expect(
      provider.authorize(
        client,
        {
          codeChallenge: 'c',
          redirectUri: 'https://claude.ai/api/mcp/auth_callback',
          resource: new URL('https://other.com/mcp'),
        },
        fakeRes(),
      ),
    ).rejects.toThrow(/resource/);
    await expect(startAuth(provider, client, ['admin'])).rejects.toThrow(/Unsupported scope/);
  });

  it('accepts static API keys and rate-limits password guessing', async () => {
    const { provider } = setup();
    expect((await provider.verifyAccessToken('abcdefghijklmnopqrstuvwxyz0123')).clientId).toBe(
      'api-key:ci',
    );
    await expect(provider.verifyAccessToken('nope')).rejects.toThrow();
    for (let i = 0; i < 10; i++) provider.recordFailure('9.9.9.9');
    expect(provider.checkRateLimit('9.9.9.9')).toBe(false);
    expect(provider.checkRateLimit('8.8.8.8')).toBe(true);
  });

  describe('password lockout', () => {
    afterEach(() => vi.useRealTimers());

    it('locks every IP after 30 failures spread across many IPs, then recovers', () => {
      vi.useFakeTimers();
      const { provider } = setup();
      const spam = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (let i = 0; i < 30; i++) provider.recordFailure(`10.0.0.${i}`);
      expect(provider.checkRateLimit('203.0.113.7')).toBe(false);
      expect(spam).toHaveBeenCalledWith(expect.stringContaining('[security]'));
      vi.advanceTimersByTime(15 * 60 * 1000 + 1);
      expect(provider.checkRateLimit('203.0.113.7')).toBe(true);
      spam.mockRestore();
    });

    it('blocks the correct password on the consent page while locked', async () => {
      const { provider, client } = setup();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      for (let i = 0; i < 30; i++) provider.recordFailure(`10.0.1.${i}`);
      const { requestId } = await startAuth(provider, client);
      const out = provider.handleConsent(
        { request_id: requestId, password: 'correct-horse-battery', decision: 'approve' },
        '198.51.100.1',
      );
      expect(out).toMatchObject({ kind: 'page', status: 429 });
      vi.mocked(console.error).mockRestore();
    });

    it('keeps counters across restarts', () => {
      const db = openDb(':memory:');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const first = setup('readwrite', db).provider;
      for (let i = 0; i < 10; i++) first.recordFailure('9.9.9.9');
      const restarted = new OwnerOAuthProvider(
        testConfig({
          TRANSPORT: 'http',
          PUBLIC_URL: 'https://mcp.example.com',
          ADMIN_PASSWORD: 'correct-horse-battery',
          GOOGLE_OWNER_EMAIL: 'owner@example.com',
        }),
        db,
      );
      expect(restarted.checkRateLimit('9.9.9.9')).toBe(false);
      vi.mocked(console.error).mockRestore();
    });
  });

  it('forgets registrations that never got approved after 24h', async () => {
    const { provider, client, db } = setup();
    const unused = provider.clientsStore.registerClient({
      client_id: 'spam',
      redirect_uris: ['https://spam.example/cb'],
    } as OAuthClientInformationFull);
    // Approve client-1 so it holds tokens.
    const { requestId } = await startAuth(provider, client);
    const ok = provider.handleConsent(
      { request_id: requestId, password: 'correct-horse-battery', decision: 'approve' },
      'ip',
    );
    const code = new URL((ok as { location: string }).location).searchParams.get('code')!;
    await provider.exchangeAuthorizationCode(client, code);

    db.prepare('UPDATE oauth_clients SET created_at = ?').run(Date.now() - 25 * 60 * 60 * 1000);
    await startAuth(provider, client); // authorize() runs the sweep
    expect(provider.clientsStore.getClient(unused.client_id)).toBeUndefined();
    expect(provider.clientsStore.getClient(client.client_id)).toBeDefined();
  });

  describe('consent submission (regression: "Request expired" in ChatGPT)', () => {
    const approve = (provider: OwnerOAuthProvider, requestId: string) =>
      provider.handleConsent(
        { request_id: requestId, password: 'correct-horse-battery', decision: 'approve' },
        'ip',
      );

    it('keeps pending requests across a restart (same database)', async () => {
      const { provider, client, db } = setup();
      const { requestId } = await startAuth(provider, client);
      const restarted = new OwnerOAuthProvider(
        testConfig({
          TRANSPORT: 'http',
          PUBLIC_URL: 'https://mcp.example.com',
          ADMIN_PASSWORD: 'correct-horse-battery',
          GOOGLE_OWNER_EMAIL: 'owner@example.com',
        }),
        db,
      );
      const out = approve(restarted, requestId);
      expect(out).toMatchObject({ kind: 'redirect', approved: true });
    });

    it('sends a resubmitted approval to the same redirect instead of "expired"', async () => {
      const { provider, client } = setup();
      const { requestId } = await startAuth(provider, client);
      const first = approve(provider, requestId);
      const second = approve(provider, requestId);
      expect(second).toEqual(first);
      const code = new URL((first as { location: string }).location).searchParams.get('code')!;
      await provider.exchangeAuthorizationCode(client, code);
      // The code itself stays single-use.
      await expect(provider.exchangeAuthorizationCode(client, code)).rejects.toThrow(/Invalid/);
    });

    it('still reports unknown request ids as expired', () => {
      const { provider } = setup();
      expect(approve(provider, 'not-a-real-request')).toMatchObject({ kind: 'page', status: 400 });
    });

    it('returns to the client with a meta refresh, not a 302 blocked by form-action', () => {
      const html = redirectPage(
        'https://chatgpt.com/connector_platform_oauth_redirect?code=a&state=b"<',
        true,
      );
      expect(html).toContain(
        '<meta http-equiv="refresh" content="0;url=https://chatgpt.com/connector_platform_oauth_redirect?code=a&amp;state=b&quot;&lt;">',
      );
      expect(html).toContain('Connection approved');
    });
  });

  describe('separate MCP endpoints', () => {
    const approveAndExchange = async (resource?: string) => {
      const { provider, client } = setup();
      const { requestId, html } = await startAuth(provider, client, [], resource);
      const out = provider.handleConsent(
        { request_id: requestId, password: 'correct-horse-battery', decision: 'approve' },
        'ip',
      );
      const code = new URL((out as { location: string }).location).searchParams.get('code')!;
      const tokens = await provider.exchangeAuthorizationCode(client, code);
      return {
        html,
        info: await provider.verifyAccessToken(tokens.access_token),
        provider,
        tokens,
        client,
      };
    };

    it('binds a token to the GTM endpoint and names it on the consent page', async () => {
      const { html, info, provider, tokens, client } = await approveAndExchange(
        'https://mcp.example.com/mcp/gtm',
      );
      expect(html).toContain('<strong>Google Tag Manager</strong> MCP');
      expect(info.resource?.href).toBe('https://mcp.example.com/mcp/gtm');
      // Refresh keeps the binding.
      const refreshed = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
      expect((await provider.verifyAccessToken(refreshed.access_token)).resource?.href).toBe(
        'https://mcp.example.com/mcp/gtm',
      );
    });

    it('binds a token to the Search Console & Analytics endpoint', async () => {
      const { html, info } = await approveAndExchange('https://mcp.example.com/mcp');
      expect(html).toContain('<strong>Google Search Console &amp; Analytics</strong> MCP');
      expect(info.resource?.href).toBe('https://mcp.example.com/mcp');
    });

    it('rejects resources that are not one of our MCP endpoints', async () => {
      const { provider, client } = setup();
      await expect(
        startAuth(provider, client, [], 'https://mcp.example.com/mcp/unknown'),
      ).rejects.toThrow(/Unknown resource/);
    });
  });
});
