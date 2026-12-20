import "./features/timeline/editing-timeline.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { DesignSystemProvider } from "./design-system/index.ts";
import { installChunkRecovery } from "./lazy-recovery.tsx";
import "./styles.css";
import "./design-system/tokens.css";
import "./design-system/components.css";
import "./features/design-gallery/gallery.css";
import "./design-system/pipeline.css";

import "./design-system/skins.css";
import "./canvas-theme.css";
import "./ui-icons.css";
import "./image-refine.css";

// A tab left open across a web update fails to import the old chunk files: reload once to pick up the new build (see lazy-recovery.tsx).
installChunkRecovery();

const root = document.getElementById("root");
if (root) createRoot(root).render(<DesignSystemProvider><App /></DesignSystemProvider>);

import "./features/node-ops/generation-controls.css";
