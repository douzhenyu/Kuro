import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // The Desktop UI talks to the local Daemon through the dev server, so no
    // cross-origin request is needed in development. Loopback-only host checks
    // on the Daemon remain in force for direct callers.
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
});
