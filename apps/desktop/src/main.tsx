import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
// The established OSS diff renderer's own stylesheet (ADR-0010).
import "react-diff-view/style/index.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
