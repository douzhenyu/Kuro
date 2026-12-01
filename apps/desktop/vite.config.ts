import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * The published human control token (ADR-0012) lives beside the runtime store.
 * The dev proxy attaches it to the control endpoints only, server-side, so the
 * token is never inlined into the browser bundle and never reaches a Harness.
 */
function controlTokenFile(): string {
  const stateDb =
    process.env.KURO_STATE_DB?.trim() || path.join(homedir(), ".kuro", "state.db");
  return (
    process.env.KURO_CONTROL_TOKEN_FILE?.trim() ||
    path.join(path.dirname(stateDb), "control.token")
  );
}

function readControlToken(): string | null {
  try {
    const token = readFileSync(controlTokenFile(), "utf8").trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/** Endpoints the Daemon only accepts from a human holding the control token. */
const CONTROL_PATHS = [
  /\/api\/missions\/[^/]+\/permission-requests\/[^/]+\/decision(?:\?|$)/,
  /\/api\/missions\/[^/]+\/worker-runs\/[^/]+\/message(?:\?|$)/,
  /\/api\/missions\/[^/]+\/worker-runs\/[^/]+\/control(?:\?|$)/,
  /\/api\/missions\/[^/]+\/open(?:\?|$)/,
];

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  build: {
    rollupOptions: {
      onwarn(warning, warn) {
        // zod ships a `/*#__PURE__*/` annotation Rollup cannot interpret. The
        // notice is about a dependency's comment, not this app's code.
        const meta = warning as { code?: string; id?: string };
        if (
          meta.code === "INVALID_ANNOTATION" &&
          (meta.id ?? "").includes("node_modules/zod")
        ) {
          return;
        }
        warn(warning);
      },
      output: {
        // Keep the established OSS renderers in their own chunks instead of one
        // oversized application bundle.
        manualChunks: {
          react: ["react", "react-dom"],
          diff: ["react-diff-view"],
          markdown: ["react-markdown", "remark-gfm"],
          motion: ["framer-motion"],
          icons: ["lucide-react"],
          core: ["@kuro/core"],
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4317",
        changeOrigin: false,
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq, req) => {
            const url = req.url ?? "";
            if (!CONTROL_PATHS.some((pattern) => pattern.test(url))) return;
            const token = readControlToken();
            if (token !== null) {
              proxyReq.setHeader("authorization", `Bearer ${token}`);
            }
          });
        },
      },
      "/health": {
        target: "http://127.0.0.1:4317",
        changeOrigin: false,
      },
    },
  },
});
