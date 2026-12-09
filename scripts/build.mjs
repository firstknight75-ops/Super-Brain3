import { build } from "esbuild";
import { writeFile } from "node:fs/promises";
const result=await build({
  entryPoints:["src/server.ts"],outfile:"dist/server.mjs",bundle:true,platform:"node",
  format:"esm",target:"node24",packages:"external",metafile:true,
});
await writeFile("dist/inputs.json",JSON.stringify(Object.keys(result.metafile.inputs).sort(),null,2));
