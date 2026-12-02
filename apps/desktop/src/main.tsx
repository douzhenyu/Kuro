import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
// The established OSS diff renderer's own stylesheet (ADR-0010).
import "react-diff-view/style/index.css";
import { App } from "./App";
import { bootstrapKuroApi } from "./lib/bootstrap";

/**
 * The one place the app learns where its Daemon lives. A Tauri shell hands over
 * the supervised Daemon's URL and in-memory control token; a plain browser gets
 * the default local URL and behaves exactly as it did before the native shell
 * existed (ADR-0014).
 */
void (async () => {
  const { api } = await bootstrapKuroApi();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App api={api} />
    </StrictMode>,
  );
})();
