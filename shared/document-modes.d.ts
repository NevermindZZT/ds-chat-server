export type DocumentMode = 'auto' | 'text' | 'images' | 'retrieval' | 'none'

export declare const DOCUMENT_MODES: readonly DocumentMode[]
export declare const isDocumentMode: (value: unknown) => value is DocumentMode
