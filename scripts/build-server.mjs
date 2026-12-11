import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

/**
 * 把服务端打成单文件 ESM。
 *
 * better-sqlite3 是原生模块，必须 external；运行镜像只复制它的 lib 和当前架构的 .node。
 * 其余依赖（Fastify、MCP SDK、fflate 等）全部内联，运行层不再需要 node_modules 树。
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outdir = path.join(root, 'dist-server')
const outfile = path.join(outdir, 'server.mjs')

await rm(outdir, { recursive: true, force: true })
await mkdir(outdir, { recursive: true })

const result = await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'server/index.js')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['better-sqlite3'],
  // better-sqlite3 的 CJS 入口和少数依赖仍使用 require。
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
  },
  legalComments: 'external',
  sourcemap: 'external',
  logLevel: 'info',
})

if (result.errors.length > 0) {
  process.exitCode = 1
} else {
  console.log('[build-server] wrote dist-server/server.mjs (+ source map and legal notices)')
}
