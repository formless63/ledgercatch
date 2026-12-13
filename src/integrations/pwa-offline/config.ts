// Keep this base equal to Vite's base. Paths are relative to that base.
export const pwaConfig = {
	base: "/",
	publicOfflinePaths: [] as string[],
	retired: false,
} as const;
export const workerFilename = "pwa-offline-sw.js";
export const installIcons = [
	{
		url: "pwa-offline/icon-192-5b946c5ef20f6d48.png",
		size: 192,
		purpose: "any",
	},
	{
		url: "pwa-offline/icon-512-7363d56dbb6e89c2.png",
		size: 512,
		purpose: "any",
	},
	{
		url: "pwa-offline/maskable-512-a87f84f85c5b79d7.png",
		size: 512,
		purpose: "maskable",
	},
] as const;
export const offlineFilename = "pwa-offline/offline.html";
export const publicAssets = [
	offlineFilename,
	...installIcons.map((icon) => icon.url),
] as const;
