import { resolve } from "node:path";
import { buildPaseoPlugin } from "./build-paseo-plugin";
const destination = resolve(process.argv[2] ?? ".local/builds/paseo-v1/plugin");
await buildPaseoPlugin(destination, "0.0.0");
console.log(`Staged Tether for Paseo (tested with 0.18.2, 0.19.1, 0.20.2, 0.22.2 and 0.22.4, requires 0.16.0 or later): ${destination}\nNothing installed or reloaded.`);
