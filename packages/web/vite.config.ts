import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { APP_VERSION } from "../shared/src/version.ts";

const rootDir = resolve(import.meta.dirname, "../..");

function resolveShortHash(): string {
  try {
    const hash = execSync("git rev-parse --short=7 HEAD", {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "ignore"],
    }).toString("utf8").trim();
    if (/^[0-9a-f]{4,12}$/i.test(hash)) return hash.toLowerCase();
  } catch { /* 无 git 环境时回退随机短哈希 */ }
  return randomBytes(4).toString("hex").slice(0, 7);
}

function createVersionJsonPlugin(meta: { version: string; buildId: string; builtAt: string }): Plugin {
  return {
    name: "cc-web-dock-version-json",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: `${JSON.stringify(meta, null, 2)}\n`,
      });
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, rootDir, "VITE_");
  const hubHttp = process.env.VITE_HUB_TARGET || env.VITE_HUB_TARGET || "http://127.0.0.1:3091";
  const hubWs = hubHttp.replace(/^http/, "ws");
  const isBuild = command === "build";
  const builtAt = isBuild ? new Date().toISOString() : "dev";
  const compactTs = builtAt.replace(/[-:TZ.]/g, "").slice(0, 14);
  const buildId = isBuild ? `${APP_VERSION}-${compactTs}-${resolveShortHash()}` : "dev";

  return {
    envDir: rootDir,
    define: {
      __APP_BUILD_ID__: JSON.stringify(buildId),
      __APP_BUILT_AT__: JSON.stringify(builtAt),
    },
    plugins: [
      react(),
      createVersionJsonPlugin({ version: APP_VERSION, buildId, builtAt }),
    ],
    resolve: {
      alias: {
        "@claudedock/shared": resolve(import.meta.dirname, "../shared/src/index.ts"),
      },
    },
    build: { outDir: "dist", emptyOutDir: true },
    server: {
      proxy: {
        "/ws": { target: hubWs, ws: true },
        "/api": { target: hubHttp },
        "/healthz": { target: hubHttp },
        "/updates": { target: hubHttp },
      },
    },
  };
});
