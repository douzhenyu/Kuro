import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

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
      },
      "/health": {
        target: "http://127.0.0.1:4317",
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
    },
  },
});
