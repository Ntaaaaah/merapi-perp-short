// Sandbox entrypoint: copy the committed PREDICTED.json into /output.
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("/output", { recursive: true });
await copyFile("/bot/PREDICTED.json", "/output/PREDICTED.json");
console.log("PREDICTED.json copied to /output/PREDICTED.json");
