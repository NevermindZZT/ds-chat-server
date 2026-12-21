import { copyFile, mkdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

/**
 * 把服务端打成单文件 ESM，并单独构建 OCR worker。
 *
 * better-sqlite3 是原生模块，必须 external；运行镜像只复制它的 lib 和当前架构的 .node。
 * 其余依赖（Fastify、MCP SDK、fflate、unpdf、tesseract.js 等）全部内联。
 * tesseract.js 的 worker 必须作为独立脚本运行，因此额外输出 dist-server/ocr/worker.cjs，
 * 并复制核心 wasm 与中英文 best_int 语言包。
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outdir = path.join(root, 'dist-server')
const ocrOutdir = path.join(outdir, 'ocr')
const outfile = path.join(outdir, 'server.mjs')
const require = createRequire(import.meta.url)

await rm(outdir, { recursive: true, force: true })
await mkdir(ocrOutdir, { recursive: true })

const result = await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'server/index.js')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['better-sqlite3'],
  // better-sqlite3 的 CJS 入口和少数依赖仍使用 require/__dirname。
  banner: {
    js: [
      "import { createRequire as __createRequire } from 'node:module';",
      "import { fileURLToPath as __fileURLToPath } from 'node:url';",
      "import { dirname as __pathDirname } from 'node:path';",
      'const require = __createRequire(import.meta.url);',
      'const __filename = __fileURLToPath(import.meta.url);',
      'const __dirname = __pathDirname(__filename);',
    ].join('\n'),
  },
  legalComments: 'external',
  sourcemap: 'external',
  logLevel: 'info',
})

if (result.errors.length > 0) {
  process.exitCode = 1
} else {
  await build({
    absWorkingDir: root,
    entryPoints: [path.join(root, 'server/capabilities/documents/ocr-worker.cjs')],
    outfile: path.join(ocrOutdir, 'worker.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    legalComments: 'inline',
    logLevel: 'info',
  })
  // getCore() 在当前调用方式下走通用（非 LSTM）核心；只复制实际可能加载的 wasm。
  const tesseractRequire = createRequire(require.resolve('tesseract.js/package.json'))
  const coreDir = path.dirname(tesseractRequire.resolve('tesseract.js-core/package.json'))
  for (const name of [
    'tesseract-core.wasm',
    'tesseract-core-simd.wasm',
    'tesseract-core-relaxedsimd.wasm',
  ]) {
    await copyFile(path.join(coreDir, name), path.join(ocrOutdir, name))
  }
  const langOutdir = path.join(ocrOutdir, 'lang')
  await mkdir(langOutdir, { recursive: true })
  for (const [pkg, lang] of [
    ['@tesseract.js-data/eng', 'eng'],
    ['@tesseract.js-data/chi_sim', 'chi_sim'],
  ]) {
    const langDir = path.join(
      path.dirname(require.resolve(`${pkg}/package.json`)),
      '4.0.0_best_int'
    )
    await copyFile(
      path.join(langDir, `${lang}.traineddata.gz`),
      path.join(langOutdir, `${lang}.traineddata.gz`)
    )
  }
  console.log('[build-server] wrote dist-server/server.mjs and dist-server/ocr runtime')
}
