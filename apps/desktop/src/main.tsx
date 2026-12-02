import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
// The established OSS diff renderer's own stylesheet (ADR-0010).
import "react-diff-view/style/index.css";
import { App } from "./App";
import { createKuroApiClient, resolveDaemonBaseUrl } from "./lib/api";
import { bootstrapKuroApi } from "./lib/bootstrap";

/**
 * The one place the app learns where its Daemon lives. A Tauri shell hands over
 * the supervised Daemon's URL and in-memory control token; a plain browser gets
 * the default local URL and behaves exactly as it did before the native shell
 * existed (ADR-0014).
 *
 * A failure here must never render a blank window: the app falls back to the
 * default URL and shows the shell's own error, so the user can act on it.
 */
async function mount(): Promise<void> {
  let shellError: string | null = null;
  let api = null as ReturnType<typeof createKuroApiClient> | null;
  try {
    const bootstrapped = await bootstrapKuroApi();
    api = bootstrapped.api;
    shellError = bootstrapped.shellError;
  } catch (error) {
    shellError = error instanceof Error ? error.message : String(error);
  }
  const client =
    api ?? createKuroApiClient({ baseUrl: resolveDaemonBaseUrl() });
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App api={client} shellError={shellError} />
    </StrictMode>,
  );
}

void mount();
