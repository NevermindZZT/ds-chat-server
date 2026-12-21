import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorker } from 'tesseract.js'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const OCR_IDLE_MS = 5 * 60_000

const resolveOcrAssets = () => {
  const candidates = [
    process.env.OCR_DIR,
    path.join(MODULE_DIR, 'ocr'),
    path.join(MODULE_DIR, '..', '..', '..', 'dist-server', 'ocr'),
  ].filter(Boolean)
  for (const directory of candidates) {
    const workerPath = path.join(directory, 'worker.cjs')
    const langPath = process.env.OCR_LANG_PATH || path.join(directory, 'lang')
    if (existsSync(workerPath) && existsSync(path.join(langPath, 'eng.traineddata.gz'))) {
      return { workerPath, langPath }
    }
  }
  return null
}

export const ocrAvailable = () => Boolean(resolveOcrAssets())

let workerPromise = null
let queue = Promise.resolve()
let active = 0
let idleTimer = null

async function terminateWorker() {
  const pending = workerPromise
  workerPromise = null
  if (!pending) {
    return
  }
  try {
    const worker = await pending
    await worker.terminate()
  } catch {
    // worker 初始化失败或已经退出。
  }
}

const scheduleIdleStop = () => {
  if (idleTimer) {
    clearTimeout(idleTimer)
  }
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (active === 0) {
      void terminateWorker()
    }
  }, OCR_IDLE_MS)
  idleTimer.unref?.()
}

async function getWorker() {
  if (!workerPromise) {
    const assets = resolveOcrAssets()
    if (!assets) {
      throw new Error('OCR is not available in this deployment.')
    }
    workerPromise = createWorker('eng+chi_sim', 1, {
      workerPath: assets.workerPath,
      langPath: assets.langPath,
      cacheMethod: 'none',
      logger: () => {},
    }).catch((error) => {
      workerPromise = null
      throw error
    })
  }
  return workerPromise
}

/** 去掉 Tesseract 在相邻汉字之间插入的空格，保留英文单词间空格。 */
export const normalizeOcrText = (value) =>
  String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/([\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

const withWorker = (task) => {
  active += 1
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  const run = queue.then(async () => {
    const worker = await getWorker()
    try {
      return await task(worker)
    } catch (error) {
      // 识别失败可能来自已损坏的 worker，丢弃以便下次重建。
      await terminateWorker()
      throw error
    }
  })
  queue = run.catch(() => {})
  return run.finally(() => {
    active -= 1
    if (active === 0) {
      scheduleIdleStop()
    }
  })
}

/** 识别一组页面图片；单 worker 串行执行，避免并发识别争抢内存。 */
export async function recognizeImages(images, signal) {
  if (images.length === 0) {
    return []
  }
  return withWorker(async (worker) => {
    const results = []
    for (const image of images) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error('OCR aborted.')
      }
      const { data } = await worker.recognize(image.data)
      results.push({ page: image.page, text: normalizeOcrText(data.text) })
    }
    return results
  })
}
