/** Embed only our Python adapter in the single Node-compatible release. */
import { build, spawnSync } from "bun";

const archive = spawnSync([
  "uv", "run", "--quiet", "--offline", "--no-project", "--no-config", "python", "-I", "-B", "-c",
  `import sys, zipapp
zipapp.create_archive("adapters/inspire/src", sys.stdout.buffer, compressed=True,
                      filter=lambda path: path.suffix == ".py")`,
], { stderr: "inherit" });
if (!archive.success) throw new Error("Could not bundle the Inspire adapter");

const result = await build({
  entrypoints: ["src/index.ts"], outdir: "dist", target: "node",
  define: { NEVERSSH_INSPIRE_ARCHIVE: JSON.stringify(archive.stdout.toString("base64")) },
});
if (!result.success) throw new AggregateError(result.logs, "NeverSSH build failed");
