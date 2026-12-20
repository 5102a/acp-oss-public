import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { captureBuildFingerprint } from '../../scripts/build-fingerprint.ts';
import { createWebHumanTokenSource, WEB_HUMAN_TOKEN_HEADER } from './web-human-token.ts';
import { hostGuardPlugin } from './web-host-guard.ts';
import { machineNetwork } from '@acp/contract/system';
import { compressedAssets } from './performance-assets.ts';

// Environment (read with loadEnv, so a real environment variable or a .env file both work):
//   ACP_WEB_RUNTIME_URL        Runtime the /api proxy talks to (default http://127.0.0.1:8789).
//   ACP_WEB_SHOWCASE_URL       showcase server behind /showcase (default http://127.0.0.1:8790).
//   ACP_WEB_HUMAN_TOKEN_FILE   file holding the web-only credential for the user's decisions (确认定稿, 不认可, 授权发行, 确认 MV, ...).
//                              Default <repo>/runtime-data/secrets/web-human-token (relative values resolve from the repo root). The /api proxy
//                              adds it as `x-acp-human-token` to requests made by the browser from this page's own origin (see web-human-token.ts);
//                              the file is read per request, so it may appear after the Runtime starts. Without it the Runtime answers HUMAN_ONLY
//                              and the song page asks the user to restart the web service. The token is never logged.
//   ACP_ALLOWED_HOSTS / ACP_WEB_ALLOWED_HOSTS   extra host names (comma separated) the web server answers to besides IP literals, localhost, *.localhost and this
//                              machine's host name; any other Host header gets 403 (DNS-rebinding guard, see web-host-guard.ts).
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const network = machineNetwork(env, { host: { resolve, readFile: path => readFileSync(path, 'utf8'), platform: process.platform } });
  const runtimeTarget = network.webRuntimeUrl;
  const RuntimeAgent = new URL(runtimeTarget).protocol === 'https:' ? HttpsAgent : HttpAgent;
  const repoRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)), env.ACP_REPO_ROOT || '.');
  const humanToken = createWebHumanTokenSource({ repoRoot, env });
  const fingerprint = captureBuildFingerprint(repoRoot, 'web');
  // The capture time stays out of the JavaScript: a time in the bundle changes the file names of every chunk that reads it, so the same commit would never
  // rebuild to the same files. Only build-info.json (emitted below, never hashed into a file name) keeps captured_at.
  const { captured_at: _capturedAt, ...bundledFingerprint } = fingerprint;
  return {
    define: { __ACP_WEB_BUILD__: JSON.stringify(bundledFingerprint) },
    build: { manifest: true },
    // The Host check comes first (dev server and `vite preview`): the /api proxy rewrites Host, so only here is a DNS-rebound page's own name still visible.
    plugins: [hostGuardPlugin({ env }), react(), compressedAssets(), { name: 'acp-build-fingerprint',
      configureServer(server) { server.middlewares.use('/build-info.json', (_req, res) => { res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(fingerprint)); }); },
      generateBundle() { this.emitFile({ type: 'asset', fileName: 'build-info.json', source: JSON.stringify(fingerprint) }); },
    }],
    // Workspace packages are edited with the web app; keep their source live
    // instead of serving a stale optimized copy after contract/SDK changes.
    optimizeDeps: { exclude: ["@acp/contract", "@acp/sdk", "@acp/sdk/client"] },
    // The local service serves the build; Vite preview reuses the same guarded API proxy.
    preview: { host: "127.0.0.1", port: network.webPort, strictPort: true },
    server: {
      host: "127.0.0.1",
      port: network.webPort,
      strictPort: true,
      proxy: {
        "/showcase": {
          target: network.showcaseUrl,
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/showcase/, ""),
        },
        // Override per project/run to avoid coupling the workbench to one Runtime.
        "/api": {
          target: runtimeTarget,
          agent: new RuntimeAgent({ keepAlive: true }),
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/api/, ""),
          configure: (proxy) => {
            proxy.on("proxyReq", (proxyReq, req) => {
              proxyReq.removeHeader(WEB_HUMAN_TOKEN_HEADER); // a credential the client brought itself is never forwarded
              const token = humanToken.tokenFor(req.headers);
              if (token) proxyReq.setHeader(WEB_HUMAN_TOKEN_HEADER, token);
            });
          },
        },
      },
    },
  };
});
