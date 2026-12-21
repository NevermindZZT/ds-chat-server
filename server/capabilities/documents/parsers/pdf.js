import { extractImages, extractText, getDocumentProxy, inspectPages } from 'unpdf'
import { finalizePages } from './common.js'

const MAX_PDF_TEXT_PAGES = 500
const MAX_PDF_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_PDF_IMAGE_PAGES = 20

export const extractPdf = async (buffer) => {
  const pdf = await getDocumentProxy(new Uint8Array(buffer), {
    maxImageSize: 16_777_216,
    verbosity: 0,
  })
  try {
    const totalPages = pdf.numPages
    const selected = Math.min(totalPages, MAX_PDF_TEXT_PAGES)
    const pageNumbers = Array.from({ length: selected }, (_, index) => index + 1)
    const [textResult, inspected] = await Promise.all([
      extractText(pdf, { mergePages: false, pages: pageNumbers }),
      inspectPages(pdf, { pages: pageNumbers }),
    ])
    const texts = Array.isArray(textResult.text) ? textResult.text : [textResult.text]
    const scannedPages = []
    pageNumbers.forEach((page, index) => {
      const info = inspected.pages[index]
      const visible = Math.max(0, (info?.textLength ?? 0) - (info?.invisibleTextLength ?? 0))
      if (
        (visible < 20 && (info?.imageCoverage ?? 0) >= 0.6) ||
        (visible === 0 && (info?.imageCount ?? 0) > 0)
      ) {
        scannedPages.push(page)
      }
    })
    return finalizePages(
      pageNumbers.map((page, index) => ({ page, text: texts[index] ?? '' })),
      {
        parser: 'pdf',
        pageCount: totalPages,
        locationLabel: 'Page',
        paged: true,
        scannedPages,
        truncated: totalPages > selected,
      }
    )
  } finally {
    await pdf.loadingTask?.destroy?.()
  }
}

/** 从 PDF 页面提取嵌入图片（扫描件每页通常是一张整页图像），用于视觉模型或 OCR。 */
export async function extractPdfPageImages(buffer, pageNumbers) {
  const pdf = await getDocumentProxy(new Uint8Array(buffer), {
    maxImageSize: 16_777_216,
    verbosity: 0,
  })
  try {
    const pages = pageNumbers.slice(0, MAX_PDF_IMAGE_PAGES)
    const images = []
    for (const page of pages) {
      let extracted = []
      try {
        extracted = await extractImages(pdf, page, { format: 'png' })
      } catch {
        extracted = []
      }
      const best = extracted
        .filter((image) => image.data?.length && image.width > 0 && image.height > 0)
        .sort((left, right) => right.width * right.height - left.width * left.height)[0]
      if (best && best.data.length <= MAX_PDF_IMAGE_BYTES) {
        images.push({
          page,
          mediaType: 'image/png',
          data: Buffer.from(best.data),
          width: best.width,
          height: best.height,
        })
      }
    }
    return { images, pageCount: pdf.numPages }
  } finally {
    await pdf.loadingTask?.destroy?.()
  }
}

export const MAX_DOCUMENT_IMAGE_PAGES = MAX_PDF_IMAGE_PAGES
