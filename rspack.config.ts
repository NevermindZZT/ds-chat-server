import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rspack/cli'
import { rspack, type Configuration } from '@rspack/core'

const dev = process.env.NODE_ENV !== 'production'
const targets = ['chrome >= 105', 'edge >= 105', 'safari >= 16', 'firefox >= 110']
const root = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const genuiPackageDir = path.dirname(require.resolve('@changfenhuang/dsh-genui/package.json'))
const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8')
) as { version: string }

const cssLoader = {
  loader: 'builtin:lightningcss-loader',
  options: { targets },
}

type ConfigOptions = {
  /** 同源 Chat Server API 地址，默认 /api */
  apiOrigin?: string
}

/** 创建构建配置，支持自定义同源 API 地址 */
export const createConfig = ({ apiOrigin = '/api' }: ConfigOptions = {}): Configuration => ({
  mode: dev ? 'development' : 'production',
  entry: './src/main.tsx',
  output: {
    path: path.resolve(root, 'dist'),
    // 运行时按当前脚本地址推导资源路径，file:// 下异步 chunk、字体都按相对位置加载
    publicPath: 'auto',
    filename: 'static/js/[name].[contenthash:8].js',
    chunkFilename: 'static/js/async/[name].[contenthash:8].js',
    cssFilename: 'static/css/[name].[contenthash:8].css',
    cssChunkFilename: 'static/css/async/[name].[contenthash:8].css',
    assetModuleFilename: 'static/media/[name].[contenthash:8][ext]',
    clean: true,
  },
  devtool: dev ? 'cheap-module-source-map' : false,
  // 开发模式预编译异步模块，保持首次加载代码高亮和公式时的页面状态
  lazyCompilation: false,
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    // 将 .js 导入路径解析到同名 .ts、.tsx 或 .js 文件
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
    alias: {
      // GenUI 的代码块/diff/JSON 展示组件在 DSH 里来自 ui-primitives；独立站点用本地实现替代。
      '@deepseek-ai/dsh-client-ui-primitives': path.resolve(
        root,
        'src/components/genui/dshPrimitivesShim.tsx'
      ),
      // 让 GenUI 内置文案跟随站点语言设置。
      '@genui-runtime-locale': path.join(genuiPackageDir, 'src/client/i18n/index.ts'),
      // 复用 DSH 的围栏修复/解析流程（含流式部分渲染与容错）。
      '@genui-fence-resolve': path.join(genuiPackageDir, 'src/shared/fence-resolve.ts'),
      // 放宽 GenUI 内联代码长度上限，与 Chat Server 提示词保持一致。
      '@genui-limits': path.join(genuiPackageDir, 'src/client/genui-runtime/limits.ts'),
    },
  },
  module: {
    // CSS Modules 使用默认导出：`import styles from './x.module.css'`
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      { test: /\.module\.css$/, type: 'css/module', use: [cssLoader] },
      { test: /\.css$/, exclude: /\.module\.css$/, type: 'css', use: [cssLoader] },
      {
        test: /\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript', tsx: true },
            transform: { react: { runtime: 'automatic', development: dev } },
            externalHelpers: true,
          },
          env: { targets },
        },
        type: 'javascript/auto',
      },
      {
        // GenUI embed 的发行包提供 TS 源码，嵌入方负责转译。
        test: /\.(j|t)sx?$/,
        include: /@changfenhuang[\\/]dsh-genui[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript', tsx: true },
            transform: { react: { runtime: 'automatic', development: dev } },
            externalHelpers: true,
          },
          env: { targets },
        },
        type: 'javascript/auto',
      },
      { test: /\.(woff2?|ttf)$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    // 经典 defer 脚本支持 file:// 页面的资源加载
    new rspack.HtmlRspackPlugin({
      template: './src/index.html',
      scriptLoading: 'defer',
      meta: { 'application-version': version },
    }),
    new rspack.DefinePlugin({ __API_ORIGIN__: JSON.stringify(apiOrigin) }),
    new rspack.CopyRspackPlugin({
      patterns: [
        { from: path.resolve(root, 'LICENSE'), to: 'LICENSE', toType: 'file' },
        { from: path.resolve(root, 'src/favicon.svg'), to: 'favicon.svg', toType: 'file' },
        // GenUI 的可选渲染引擎（ECharts、Mermaid、Three.js、图标、地图）按需加载。
        { from: path.join(genuiPackageDir, 'lib/assets'), to: 'genui-assets' },
        { from: path.join(genuiPackageDir, 'LICENSE'), to: 'genui-assets/LICENSE.txt' },
        {
          from: path.join(genuiPackageDir, 'THIRD_PARTY_NOTICES.md'),
          to: 'genui-assets/THIRD_PARTY_NOTICES.md',
        },
      ],
    }),
  ],
  performance: { hints: false },
})

// eslint-disable-next-line import/no-default-export
export default defineConfig(createConfig())
