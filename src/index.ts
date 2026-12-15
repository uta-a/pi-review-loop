import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerReviewLoop } from "./review-loop.ts";
import { loadConfig, registerConfigCommand } from "./settings.ts";

export default function reviewLoop(pi: ExtensionAPI) {
	registerConfigCommand(pi);
	registerReviewLoop(pi, () => loadConfig(pi));
}
