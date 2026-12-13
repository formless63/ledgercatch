/** Run `bun run --cwd extension icons` after editing public/{logo,favicon}.svg. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";

const extension = join(import.meta.dirname, "..");
const web = join(extension, "../public");
const logo = readFileSync(join(web, "logo.svg"), "utf8");
const small = readFileSync(join(web, "favicon.svg"), "utf8");
// Apple clips its own corners. Android masks may crop to a circle of radius 40%.
const square = logo.replace(' rx="30"', "");
const maskable = square.replace('<g id="mark">', '<g id="mark" transform="translate(12 12) scale(.8125)">');
if (logo === square || square === maskable) throw new Error("Check logo tile and mark geometry");

function png(size: number, svg = logo) {
	return new Resvg(svg, {
		fitTo: { mode: "width", value: size },
		shapeRendering: 2,
		font: { loadSystemFonts: false },
	}).render().asPng();
}

const icons = join(extension, "public/icon");
mkdirSync(icons, { recursive: true });
const favicon = png(16, small);
const retina = png(32);
for (const size of [16, 24, 32, 48, 128]) {
	writeFileSync(join(icons, `${size}.png`), size === 16 ? favicon : png(size));
}
writeFileSync(join(web, "favicon.png"), retina);
writeFileSync(join(web, "apple-touch-icon.png"), png(180, square));

// The offline page allows no subresource loads. Embed the small paths directly.
const offline = join(web, "pwa-offline/offline.html");
const mark = small.trim().replace("<svg ", '<svg aria-hidden="true" width="40" height="40" ');
writeFileSync(offline, readFileSync(offline, "utf8").replace(/<svg .*?<\/svg>/s, mark));

// ICO directory followed by two lossless PNG frames.
const frames = [favicon, retina];
const header = Buffer.alloc(6 + 16 * frames.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(frames.length, 4);
let offset = header.length;
frames.forEach((frame, index) => {
	const entry = 6 + 16 * index;
	header[entry] = header[entry + 1] = frame.readUInt32BE(16);
	header.writeUInt16LE(1, entry + 4);
	header.writeUInt16LE(32, entry + 6);
	header.writeUInt32LE(frame.length, entry + 8);
	header.writeUInt32LE(offset, entry + 12);
	offset += frame.length;
});
writeFileSync(join(web, "favicon.ico"), Buffer.concat([header, ...frames]));

// Keep the worker's reviewed asset list and immutable filenames in sync.
const config = join(extension, "../src/integrations/pwa-offline/config.ts");
let source = readFileSync(config, "utf8");
for (const [name, bytes] of [
	["icon-192", png(192)],
	["icon-512", png(512)],
	["maskable-512", png(512, maskable)],
] as const) {
	const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
	const pattern = new RegExp(`${name}-[a-f0-9]{16}\\.png`);
	if (!pattern.test(source)) throw new Error(`Missing icon in offline config: ${name}`);
	const file = `${name}-${hash}.png`;
	writeFileSync(join(web, "pwa-offline", file), bytes);
	source = source.replace(pattern, file);
}
writeFileSync(config, source);
