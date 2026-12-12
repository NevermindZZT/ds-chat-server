import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { transform } from 'esbuild'

/**
 * 由 src/components/base/whaleArt.ts 生成 src/favicon.svg。
 *
 * 鲸鱼只维护一份路径数据：站点图标、登录页和加载动画都以 whaleArt.ts 为准，
 * 这里在每次 web 构建前重新生成，避免图标和界面里的鲸鱼慢慢对不上。
 */
const ROOT = path.resolve(import.meta.dirname, '..')
const ART = path.join(ROOT, 'src', 'components', 'base', 'whaleArt.ts')
const TARGET = path.join(ROOT, 'src', 'favicon.svg')

async function loadArt() {
  const { code } = await transform(readFileSync(ART, 'utf8'), {
    loader: 'ts',
    format: 'esm',
  })
  const encoded = Buffer.from(code, 'utf8').toString('base64')
  return await import('data:text/javascript;base64,' + encoded)
}

const art = await loadArt()
if (typeof art.WHALE_MARK !== 'string' || !art.WHALE_MARK.startsWith('M')) {
  throw new Error('whaleArt.ts does not export a usable WHALE_MARK path')
}

const svg = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" role="img" aria-label="DeepSeek Chat">',
  '  <defs>',
  '    <linearGradient id="whale" x1="0.15" y1="0" x2="0.75" y2="1">',
  '      <stop offset="0" stop-color="#6E8CFF"/>',
  '      <stop offset="0.5" stop-color="#4A67FA"/>',
  '      <stop offset="1" stop-color="#2238CE"/>',
  '    </linearGradient>',
  '  </defs>',
  '  <path d="' + art.WHALE_MARK + '" fill="url(#whale)" fill-rule="evenodd"/>',
  '</svg>',
  '',
].join('\n')

writeFileSync(TARGET, svg)
console.log('[favicon] wrote src/favicon.svg (' + svg.length + ' bytes)')
