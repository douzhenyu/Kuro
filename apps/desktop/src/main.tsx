import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { bootstrapKuroClient, type KuroBootstrapResult } from "./client/bootstrap";

/**
 * The one place the app learns where its Daemon lives
 * (`control-plane.md` §8.1). Electron hands over the supervised Daemon's URL
 * and in-memory control token; a plain browser gets the default local URL and
 * behaves exactly as before the native shell existed.
 *
 * A failure here must never render a blank window: the app still mounts and
 * shows the shell's own error, so the user can act on it.
 */
async function mount(): Promise<void> {
  let bootstrapped: KuroBootstrapResult | null = null;
  let startupError: string | null = null;
  try {
    bootstrapped = await bootstrapKuroClient();
  } catch (error) {
    startupError = error instanceof Error ? error.message : String(error);
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App
        {...(bootstrapped === null
          ? {}
          : {
              api: bootstrapped.api,
              ws: bootstrapped.ws,
              bridge: bootstrapped.bridge,
            })}
        shellError={bootstrapped?.shellError ?? startupError}
      />
    </StrictMode>,
  );
}

void mount();
