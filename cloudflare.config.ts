import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "subvid-app",
		workersDev: true,
		previewUrls: true,
		domains: ["subvid.app", "www.subvid.app"],
		compatibilityDate: "2026-06-02",
		entrypoint: "./src/worker.ts",
		assets: {
			runWorkerFirst: [
				"/",
			],
		},
	},
});
