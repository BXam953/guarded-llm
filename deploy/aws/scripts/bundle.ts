import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

// Bundles the two deployables into single files, so neither the container nor the Lambda needs node_modules.
//   build/runtime/  the AgentCore container context: app/runtime.mjs, policy.yaml (read as ../policy.yaml), Dockerfile
//   build/gate/     the gate Lambda: index.mjs
const here = (p: string) => new URL(p, import.meta.url).pathname;
rmSync(here('../build'), { recursive: true, force: true });

const common = {
  bundle: true, platform: 'node', format: 'esm', target: 'node24', minify: false, sourcemap: false, legalComments: 'none',
  // Some dependencies are CommonJS and call require(); give the ESM bundle one.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
} as const;

await build({ ...common, entryPoints: [here('../src/runtime.ts')], outfile: here('../build/runtime/app/runtime.mjs') });
copyFileSync(here('../../../examples/refund-agent/policy.yaml'), here('../build/runtime/policy.yaml'));
copyFileSync(here('../runtime/Dockerfile'), here('../build/runtime/Dockerfile'));

await build({ ...common, entryPoints: [here('../src/gate.ts')], outfile: here('../build/gate/index.mjs') });
mkdirSync(here('../build/site'), { recursive: true });
for (const f of ['index.html', 'examples.json']) copyFileSync(here(`../../../examples/refund-agent/demo/${f}`), here(`../build/site/${f}`));
console.log('bundled: build/runtime, build/gate, build/site');
