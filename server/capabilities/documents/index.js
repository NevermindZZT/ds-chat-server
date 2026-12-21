import { DOCUMENTS_SERVER_NAME } from './constants.js'
import { prepareDocumentRequest } from './service.js'

export const documentsCapability = {
  id: 'documents',
  serverName: DOCUMENTS_SERVER_NAME,
  async setup(context) {
    if (context.kind === 'deepseek') {
      return null
    }
    try {
      const prepared = await prepareDocumentRequest({
        body: context.body,
        model: context.model,
        kind: context.kind,
        userId: context.userId,
        loadFile: context.loadFile,
        signal: context.signal,
      })
      return { body: prepared.body, tools: prepared.tools, execute: prepared.execute }
    } catch (error) {
      const wrapped = new Error(error instanceof Error ? error.message : String(error))
      wrapped.code = 'document_processing_failed'
      wrapped.statusCode = 400
      throw wrapped
    }
  },
}
