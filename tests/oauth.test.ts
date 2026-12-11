import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HubService } from '../src/domain/hub-service.js';
import { startHubHttpServer, type RunningHubServer } from '../src/server/http-server.js';

function makePkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return { verifier, challenge };
}

describe('Dual Auth: MCP OAuth 2.1 (PKCE + DCR + Refresh + Revoke) alongside Static Bearer', () => {
  let tmpDir: string;
  let hub: HubService;
  let running: RunningHubServer;
  const rwToken = 'th_oauth_test_master_token';
  const roToken = 'thr_oauth_test_readonly_token';

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-team-hub-oauth-'));
    hub = new HubService({
      dbPath: path.join(tmpDir, 'server', 'teamhub.db'),
      blobsDir: path.join(tmpDir, 'server', 'blobs'),
      signingSecret: 'oauth-test-signing-secret',
    });
    running = await startHubHttpServer({
      hub,
      host: '127.0.0.1',
      port: 0,
      token: rwToken,
      readonlyToken: roToken,
    });
  });

  afterEach(async () => {
    await running.close();
    hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('publishes RFC 9728 / RFC 8414 discovery metadata and WWW-Authenticate challenge on /mcp', async () => {
    const unauthMcp = await fetch(`${running.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauthMcp.status, 401);
    const wwwAuth = unauthMcp.headers.get('www-authenticate') || '';
    assert.match(wwwAuth, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);

    const prm = (await (await fetch(`${running.url}/.well-known/oauth-protected-resource`)).json()) as {
      resource: string;
      authorization_servers: string[];
    };
    assert.equal(prm.resource, `${running.url}/mcp`);
    assert.deepEqual(prm.authorization_servers, [running.url]);

    const asMeta = (await (await fetch(`${running.url}/.well-known/oauth-authorization-server`)).json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    assert.equal(asMeta.issuer, running.url);
    assert.equal(asMeta.authorization_endpoint, `${running.url}/oauth/authorize`);
    assert.equal(asMeta.token_endpoint, `${running.url}/oauth/token`);
    assert.equal(asMeta.registration_endpoint, `${running.url}/oauth/register`);
    assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);
  });

  it('completes DCR + PKCE S256 + MCP read/write + static Bearer coexistence + refresh rotation & replay defense', async () => {
    // Reject unsafe redirect_uri
    const badReg = await fetch(`${running.url}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Evil', redirect_uris: ['javascript:alert(1)'] }),
    });
    assert.equal(badReg.status, 400);

    // Dynamic Client Registration (public PKCE client)
    const redirectUri = 'http://127.0.0.1:54321/callback';
    const regRes = await fetch(`${running.url}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'T3 Code Laptop',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(regRes.status, 201);
    const clientMeta = (await regRes.json()) as { client_id: string };
    assert.ok(clientMeta.client_id.startsWith('thc_'));

    const { verifier, challenge } = makePkcePair();
    const state = 'state_xyz_123';

    // GET consent page
    const consentGet = await fetch(
      `${running.url}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientMeta.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=${state}&scope=readwrite`,
    );
    assert.equal(consentGet.status, 200);
    assert.match(await consentGet.text(), /T3 Code Laptop/);

    // POST deny redirects with access_denied
    const denyRes = await fetch(`${running.url}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientMeta.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        decision: 'deny',
      }),
    });
    assert.equal(denyRes.status, 302);
    assert.match(denyRes.headers.get('location') || '', /error=access_denied/);

    // POST wrong Hub token -> 401
    const badTokRes = await fetch(`${running.url}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientMeta.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        decision: 'approve',
        hub_token: 'th_wrong',
      }),
    });
    assert.equal(badTokRes.status, 401);

    // POST valid Hub token -> 302 with code & state
    const approveRes = await fetch(`${running.url}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientMeta.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        scope: 'readwrite',
        decision: 'approve',
        hub_token: rwToken,
      }),
    });
    assert.equal(approveRes.status, 302);
    const cbUrl = new URL(approveRes.headers.get('location')!);
    assert.equal(cbUrl.searchParams.get('state'), state);
    const code = cbUrl.searchParams.get('code')!;
    assert.ok(code.startsWith('thcode_'));

    // Wrong PKCE verifier fails
    const badPkce = await fetch(`${running.url}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientMeta.client_id,
        redirect_uri: redirectUri,
        code_verifier: 'wrong_verifier_value',
      }),
    });
    assert.equal(badPkce.status, 400);

    // Correct PKCE verifier succeeds
    const tokRes = await fetch(`${running.url}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientMeta.client_id,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = (await tokRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      scope: string;
    };
    assert.equal(tokens.token_type, 'Bearer');
    assert.equal(tokens.scope, 'readwrite');
    assert.ok(tokens.access_token.startsWith('thoa_'));
    assert.ok(tokens.refresh_token.startsWith('thor_'));

    // Replaying authorization code is rejected
    const replayCode = await fetch(`${running.url}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientMeta.client_id,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    assert.equal(replayCode.status, 400);

    // Connect official MCP client using OAuth access_token
    const oauthMcpClient = new Client({ name: 'oauth-mcp-client', version: '1.0.0' });
    const oauthTransport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    });
    await oauthMcpClient.connect(oauthTransport);
    const createdProj = await oauthMcpClient.callTool({
      name: 'project_upsert',
      arguments: { slug: 'oauth-project', name: 'OAuth 测试项目' },
    });
    assert.notEqual(createdProj.isError, true);
    await oauthMcpClient.close();

    // Static Bearer token works simultaneously (dual-mode verification)
    const staticInfo = await fetch(`${running.url}/api/v1/info`, {
      headers: { Authorization: `Bearer ${rwToken}` },
    });
    assert.equal(staticInfo.status, 200);
    const staticJson = (await staticInfo.json()) as { counts: { projects: number }; authMethod: string };
    assert.equal(staticJson.counts.projects, 1);
    assert.equal(staticJson.authMethod, 'static_bearer');

    // Refresh token rotation
    const refreshRes = await fetch(`${running.url}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientMeta.client_id,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = (await refreshRes.json()) as { access_token: string; refresh_token: string };
    assert.notEqual(refreshed.access_token, tokens.access_token);
    assert.notEqual(refreshed.refresh_token, tokens.refresh_token);

    // Reusing old rotated refresh_token revokes the whole family!
    const replayRefresh = await fetch(`${running.url}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientMeta.client_id,
      }),
    });
    assert.equal(replayRefresh.status, 400);

    // Family revocation invalidates the newly issued access token too
    const afterReplay = await fetch(`${running.url}/api/v1/info`, {
      headers: { Authorization: `Bearer ${refreshed.access_token}` },
    });
    assert.equal(afterReplay.status, 401);
  });

  it('clamps OAuth scope to readonly when approved with readonlyToken and supports Web UI family revocation', async () => {
    const redirectUri = 'http://localhost:41111/cb';
    const reg = (await (
      await fetch(`${running.url}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Readonly Viewer', redirect_uris: [redirectUri] }),
      })
    ).json()) as { client_id: string };

    const { verifier, challenge } = makePkcePair();
    const approve = await fetch(`${running.url}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'readwrite', // tries to request readwrite, but approves with readonlyToken!
        decision: 'approve',
        hub_token: roToken,
      }),
    });
    assert.equal(approve.status, 302);
    const code = new URL(approve.headers.get('location')!).searchParams.get('code')!;

    const tok = (await (
      await fetch(`${running.url}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: reg.client_id,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      })
    ).json()) as { access_token: string; scope: string };
    assert.equal(tok.scope, 'readonly');

    // Read works, write is blocked
    const roRead = await fetch(`${running.url}/api/v1/info`, {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    assert.equal(roRead.status, 200);
    const roWrite = await fetch(`${running.url}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'blocked' }),
    });
    assert.equal(roWrite.status, 403);

    // Admin lists sessions and revokes via /api/v1/oauth/revoke-family
    const list = (await (
      await fetch(`${running.url}/api/v1/oauth/clients`, {
        headers: { Authorization: `Bearer ${rwToken}` },
      })
    ).json()) as { sessions: Array<{ familyId: string; revoked: boolean }> };
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0]?.revoked, false);

    const revRes = await fetch(`${running.url}/api/v1/oauth/revoke-family`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ familyId: list.sessions[0]!.familyId }),
    });
    assert.equal(revRes.status, 200);

    const afterRev = await fetch(`${running.url}/api/v1/info`, {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    assert.equal(afterRev.status, 401);
  });

  it('tracks client status/lastUsedAt, deletes revoked sessions & orphan clients, guards active ones, and GCs 24h orphans', async () => {
    const redirectUri = 'http://127.0.0.1:45555/cb';
    const registerOne = async (name: string) => {
      const res = await fetch(`${running.url}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
      });
      assert.equal(res.status, 201);
      return ((await res.json()) as { client_id: string }).client_id;
    };

    const activeClientId = await registerOne('Active Client');
    const orphanClientId = await registerOne('Abandoned Orphan');
    const inFlightClientId = await registerOne('In-Flight Auth Code Client');
    const staleOrphanId = await registerOne('Stale 48h Orphan');

    // Backdate staleOrphanId by 48 hours to verify 24h on-demand GC during next /oauth/register
    const oldTs = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    hub.db.prepare('UPDATE oauth_clients SET created_at = ? WHERE client_id = ?').run(oldTs, staleOrphanId);

    // Give inFlightClientId an active unused authorization code (should NOT be purged as orphan)
    const inFlightPkce = makePkcePair();
    const inFlightAuth = await fetch(`${running.url}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: inFlightClientId,
        redirect_uri: redirectUri,
        code_challenge: inFlightPkce.challenge,
        code_challenge_method: 'S256',
        scope: 'readwrite',
        decision: 'approve',
        hub_token: rwToken,
      }),
    });
    assert.equal(inFlightAuth.status, 302);

    // Complete full OAuth flow for activeClientId and use token once to populate lastUsedAt
    const activePkce = makePkcePair();
    const approveRes = await fetch(`${running.url}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: activeClientId,
        redirect_uri: redirectUri,
        code_challenge: activePkce.challenge,
        code_challenge_method: 'S256',
        scope: 'readwrite',
        decision: 'approve',
        hub_token: rwToken,
      }),
    });
    const code = new URL(approveRes.headers.get('location')!).searchParams.get('code')!;
    const tok = (await (
      await fetch(`${running.url}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: activeClientId,
          redirect_uri: redirectUri,
          code_verifier: activePkce.verifier,
        }),
      })
    ).json()) as { access_token: string };
    assert.equal(
      (await fetch(`${running.url}/api/v1/info`, { headers: { Authorization: `Bearer ${tok.access_token}` } })).status,
      200,
    );

    // Triggering another DCR automatically GCs the 48h stale orphan, while keeping fresh orphans
    const freshClientId = await registerOne('Fresh Client');
    const list1 = (await (
      await fetch(`${running.url}/api/v1/oauth/clients`, {
        headers: { Authorization: `Bearer ${rwToken}` },
      })
    ).json()) as {
      clients: Array<{ clientId: string; status: string; lastUsedAt: string | null }>;
      sessions: Array<{ familyId: string; clientId: string; status: string; revoked: boolean }>;
    };
    assert.equal(list1.clients.some((c) => c.clientId === staleOrphanId), false);
    const activeClientRow = list1.clients.find((c) => c.clientId === activeClientId)!;
    assert.equal(activeClientRow.status, 'active');
    assert.ok(activeClientRow.lastUsedAt);
    assert.equal(list1.clients.find((c) => c.clientId === orphanClientId)?.status, 'orphan');

    const activeFamilyId = list1.sessions[0]!.familyId;

    // Readonly token cannot delete sessions or purge orphans
    assert.equal(
      (
        await fetch(`${running.url}/api/v1/oauth/purge-orphans`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${roToken}` },
        })
      ).status,
      403,
    );

    // Active session & active client cannot be deleted directly (409)
    assert.equal(
      (
        await fetch(`${running.url}/api/v1/oauth/sessions/${encodeURIComponent(activeFamilyId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${rwToken}` },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await fetch(`${running.url}/api/v1/oauth/clients/${encodeURIComponent(activeClientId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${rwToken}` },
        })
      ).status,
      409,
    );
    // Client with an unexpired in-flight auth code also cannot be deleted (409)
    assert.equal(
      (
        await fetch(`${running.url}/api/v1/oauth/clients/${encodeURIComponent(inFlightClientId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${rwToken}` },
        })
      ).status,
      409,
    );
    // Malformed URL percent-encoding returns 400 instead of 500
    assert.equal(
      (
        await fetch(`${running.url}/api/v1/oauth/clients/%E0%A4%A`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${rwToken}` },
        })
      ).status,
      400,
    );

    // Purge orphans deletes abandoned orphans (orphanClientId + freshClientId) but protects active & in-flight code clients
    const purgeOrphRes = (await (
      await fetch(`${running.url}/api/v1/oauth/purge-orphans`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json()) as { deletedClients: number; deletedClientIds: string[] };
    assert.equal(purgeOrphRes.deletedClients, 2);
    assert.ok(purgeOrphRes.deletedClientIds.includes(orphanClientId));
    assert.ok(purgeOrphRes.deletedClientIds.includes(freshClientId));
    assert.equal(purgeOrphRes.deletedClientIds.includes(inFlightClientId), false);

    // Revoke active session -> status becomes revoked -> can delete session and then client
    await fetch(`${running.url}/api/v1/oauth/revoke-family`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rwToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ familyId: activeFamilyId }),
    });
    const listAfterRevoke = (await (
      await fetch(`${running.url}/api/v1/oauth/clients`, { headers: { Authorization: `Bearer ${rwToken}` } })
    ).json()) as { clients: Array<{ clientId: string; status: string }>; sessions: Array<{ status: string }> };
    assert.equal(listAfterRevoke.sessions[0]?.status, 'revoked');
    assert.equal(listAfterRevoke.clients.find((c) => c.clientId === activeClientId)?.status, 'revoked');

    const delSessRes = await fetch(`${running.url}/api/v1/oauth/sessions/${encodeURIComponent(activeFamilyId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${rwToken}` },
    });
    assert.equal(delSessRes.status, 200);

    const delClientRes = await fetch(`${running.url}/api/v1/oauth/clients/${encodeURIComponent(activeClientId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${rwToken}` },
    });
    assert.equal(delClientRes.status, 200);

    const listFinal = (await (
      await fetch(`${running.url}/api/v1/oauth/clients`, { headers: { Authorization: `Bearer ${rwToken}` } })
    ).json()) as { clients: Array<{ clientId: string }>; sessions: unknown[] };
    assert.equal(listFinal.sessions.length, 0);
    assert.equal(listFinal.clients.some((c) => c.clientId === activeClientId), false);
  });
});
