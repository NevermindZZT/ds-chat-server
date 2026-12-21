import { documentsCapability } from './documents/index.js'
import { webCapability } from './web/index.js'

export { buildCapabilityRuntime } from './registry.js'

export const chatCapabilities = [webCapability, documentsCapability]
export const webCapabilities = [webCapability]
