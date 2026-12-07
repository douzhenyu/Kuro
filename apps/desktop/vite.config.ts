import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  // Relative asset URLs: the packaged Electron shell loads the built renderer
  // from `file://` via `window.loadFile("../dist/index.html")`.
  base: "./",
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
          icons: ["lucide-react"],
          xterm: ["@xterm/xterm", "@xterm/addon-fit"],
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
      },
      "/health": {
        target: "http://127.0.0.1:4317",
        changeOrigin: false,
      },
      // One WebSocket carries both the event stream and the PTY frames.
      "/ws": {
        target: "http://127.0.0.1:4317",
        ws: true,
        changeOrigin: false,
      },
    },
  },
  // `vite preview` must speak to the local Daemon out of the box. Reuse the
  // SAME port and a plain pass-through proxy so the Daemon's allowed origins do
  // not need widening. Like the dev proxy, it adds no auth header of any kind.
  preview: {
    port: 1420,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:4317", changeOrigin: false },
      "/health": { target: "http://127.0.0.1:4317", changeOrigin: false },
      "/ws": { target: "http://127.0.0.1:4317", ws: true, changeOrigin: false },
    },
  },
});
