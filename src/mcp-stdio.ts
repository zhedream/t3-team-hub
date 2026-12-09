import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { resolveProfile } from './config.js';
import { HubApiClient } from './client/api-client.js';

export async function runStdioMcpProxy(opts: { profileName?: string; homeDir?: string } = {}): Promise<void> {
  const { name: profileName, profile } = resolveProfile(opts.profileName, opts.homeDir);
  const apiClient = new HubApiClient({
    baseUrl: profile.url,
    token: profile.token,
    profileName,
    homeDir: opts.homeDir,
  });

  const remoteClient = new Client({ name: 't3-team-hub-stdio-proxy', version: '0.1.0' });
  const remoteTransport = new StreamableHTTPClientTransport(new URL(`${profile.url}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${profile.token}`,
      },
    },
  });
  await remoteClient.connect(remoteTransport);

  const stdioServer = new Server(
    { name: 't3-team-hub', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  const localExtraTools = [
    {
      name: 'asset_fetch_local',
      description:
        '（本地 stdio 代理专属）将远端附件 (A-xxxx)、交接单 (H-xxxx) 或文档 (hub://doc/...) 直接拉取到本机 ~/.t3-team-hub/cache/<profile>/ 目录并返回本机绝对路径，供 Python/Node 脚本直接处理。',
      inputSchema: {
        type: 'object' as const,
        properties: {
          ref: { type: 'string', description: '资源引用，如 A-0001、H-0001 或 hub://doc/...' },
          outPath: { type: 'string', description: '可选自定义输出路径；省略则自动存入本地缓存目录' },
        },
        required: ['ref'],
      },
    },
    {
      name: 'asset_upload_local',
      description:
        '（本地 stdio 代理专属）通过独立流式 HTTP 通道直接上传本机文件到中心服务（文件内容不进入 LLM 上下文），返回附件 ID 与短时签名链接。',
      inputSchema: {
        type: 'object' as const,
        properties: {
          filePath: { type: 'string', description: '本机绝对或相对文件路径' },
          summary: { type: 'string', description: '附件简短摘要' },
          handoffId: { type: 'string', description: '可选关联交接单 ID，如 H-0001' },
          docId: { type: 'string' },
          projectSlug: { type: 'string' },
          teamSlug: { type: 'string' },
          actorRole: { type: 'string' },
        },
        required: ['filePath'],
      },
    },
  ];

  stdioServer.setRequestHandler(ListToolsRequestSchema, async () => {
    const remote = await remoteClient.listTools();
    return {
      tools: [...remote.tools, ...localExtraTools],
    };
  });

  stdioServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const objArgs = (args ?? {}) as Record<string, unknown>;

    if (name === 'asset_fetch_local') {
      try {
        const res = await apiClient.fetchToLocal(String(objArgs.ref || ''), {
          outPath: objArgs.outPath ? String(objArgs.outPath) : undefined,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
        };
      }
    }

    if (name === 'asset_upload_local') {
      try {
        const res = await apiClient.uploadFile(String(objArgs.filePath || ''), {
          summary: objArgs.summary ? String(objArgs.summary) : undefined,
          handoffId: objArgs.handoffId ? String(objArgs.handoffId) : undefined,
          docId: objArgs.docId ? String(objArgs.docId) : undefined,
          projectSlug: objArgs.projectSlug ? String(objArgs.projectSlug) : undefined,
          teamSlug: objArgs.teamSlug ? String(objArgs.teamSlug) : undefined,
          actorRole: objArgs.actorRole ? String(objArgs.actorRole) : undefined,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
        };
      }
    }

    return await remoteClient.callTool({ name, arguments: objArgs });
  });

  const stdioTransport = new StdioServerTransport();
  await stdioServer.connect(stdioTransport);
}
