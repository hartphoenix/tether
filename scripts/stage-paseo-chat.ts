import { resolve } from "node:path";
import { buildPaseoPlugin } from "./build-paseo-plugin";
const destination = resolve(process.argv[2] ?? ".local/builds/paseo-v1/plugin");
await buildPaseoPlugin(destination, "0.0.0");
console.log(`Staged Tether for Paseo (tested with 0.18.2 and 0.19.1, requires 0.11.2 or later): ${destination}\nNothing installed or reloaded.`);
