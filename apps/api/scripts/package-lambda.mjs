// Builds the Lambda artifact: one ESM bundle of src/lambda.ts and a deterministic zip.
//
//   pnpm --filter @certlab/api package:lambda
//
// Output (Git-ignored, under dist/):
//   dist/lambda-package/index.mjs   the bundle; the Lambda handler is `index.handler`
//   dist/lambda-package/lambda.zip  the zip that infra/envs/stage uploads
//
// The zip is reproducible: one entry, fixed timestamp, fixed permissions, no compression (so the
// bytes do not depend on the zlib version of the machine). Building the same commit with the same
// locked dependencies twice yields the same SHA-256. See docs/stage-api-deploy.md.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

import { build } from 'esbuild';

const apiRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(apiRoot, 'dist', 'lambda-package');
const bundleName = 'index.mjs';
const zipName = 'lambda.zip';

// The Lambda runtime is nodejs26.x, so the bundle targets node26. Keep both in sync (see
// docs/stage-api-deploy.md before changing them).
const target = 'node26';

// 1980-01-01 00:00:00, the earliest timestamp the zip format can store.
const dosTime = 0;
const dosDate = (1 << 5) | 1;

/** Builds a zip with a single stored (uncompressed) entry and fixed metadata. */
function createZip(name, content) {
  const nameBytes = Buffer.from(name, 'utf8');
  const checksum = crc32(content);
  const versionNeeded = 10;
  const unixRegularFile0644 = ((0o100644 << 16) | 0) >>> 0;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(versionNeeded, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 names
  local.writeUInt16LE(0, 8); // stored
  local.writeUInt16LE(dosTime, 10);
  local.writeUInt16LE(dosDate, 12);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(0, 28);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, version 2.0
  central.writeUInt16LE(versionNeeded, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt16LE(dosTime, 12);
  central.writeUInt16LE(dosDate, 14);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(unixRegularFile0644, 38);
  central.writeUInt32LE(0, 42);

  const centralOffset = local.length + nameBytes.length + content.length;
  const centralSize = central.length + nameBytes.length;

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([local, nameBytes, content, central, nameBytes, end]);
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

await build({
  entryPoints: [join(apiRoot, 'src', 'lambda.ts')],
  outfile: join(outDir, bundleName),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target,
  // Keep minify off. If it is ever enabled, also set keepNames: true: the logs report errorType from
  // constructor.name, which minification would turn into a mangled name.
  minify: false,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  // CommonJS dependencies (such as pino) call require() on Node built-ins, which an ESM bundle
  // does not define.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
  },
});

const bundle = await readFile(join(outDir, bundleName));
const zip = createZip(bundleName, bundle);
await writeFile(join(outDir, zipName), zip);

const hash = createHash('sha256').update(zip).digest('hex');
console.log(`Built dist/lambda-package/${zipName} (${zip.length} bytes, target ${target}).`);
console.log(`sha256 ${hash}`);
