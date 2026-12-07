import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { constants, brotliCompressSync, gzipSync } from 'node:zlib'

/**
 * 为 dist/static 里的构建产物生成 .br / .gz 预压缩副本。
 *
 * 服务端用 @fastify/static 的 preCompressed 直接下发，首次打开聊天页面时传输体积
 * 大约只剩三分之一。文件名带内容哈希，所以这里不做增量判断，每次构建整体重写；
 * index.html 不带哈希，故意不参与预压缩，避免升级后下发过期的外壳。
 */
const ROOT = path.resolve(import.meta.dirname, '..')
const TARGET_DIR = path.join(ROOT, 'dist', 'static')
const COMPRESSIBLE = new Set(['.js', '.css', '.map', '.json', '.svg'])
const MIN_BYTES = 1024
const BROTLI_OPTIONS = {
  params: { [constants.BROTLI_PARAM_QUALITY]: 10 },
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walk(full)))
    } else if (entry.isFile() && COMPRESSIBLE.has(path.extname(entry.name))) {
      files.push(full)
    }
  }
  return files
}

async function main() {
  let files
  try {
    files = await walk(TARGET_DIR)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      console.warn('[precompress] dist/static is missing; run the web build first.')
      return
    }
    throw error
  }

  let sourceBytes = 0
  let brotliBytes = 0
  let gzipBytes = 0
  let count = 0

  for (const file of files) {
    const info = await stat(file)
    if (info.size < MIN_BYTES) {
      continue
    }
    const source = await readFile(file)
    const brotli = brotliCompressSync(source, BROTLI_OPTIONS)
    const gzip = gzipSync(source, { level: 9 })
    await Promise.all([writeFile(`${file}.br`, brotli), writeFile(`${file}.gz`, gzip)])
    sourceBytes += source.byteLength
    brotliBytes += brotli.byteLength
    gzipBytes += gzip.byteLength
    count += 1
  }

  if (count === 0) {
    console.log('[precompress] nothing to compress.')
    return
  }
  const kb = (bytes) => `${(bytes / 1024).toFixed(0)} kB`
  console.log(
    `[precompress] ${count} files: ${kb(sourceBytes)} raw, ${kb(brotliBytes)} brotli, ${kb(gzipBytes)} gzip`
  )
}

await main()
