import type { ComponentType, Context, ReactNode } from 'react'

/** Minimal type surface of the GenUI embed runtime; the package source is bundled by Rspack. */
export type GenuiSpec = Record<string, unknown>

export type GenuiActionHandler = (action: string, payload: Record<string, unknown>) => void

export interface GenuiBlockProps {
  spec: GenuiSpec
  stateKey?: string | undefined
  animateEntrance?: boolean | undefined
  initialState?: unknown
  onStateChange?: ((state: unknown) => void) | undefined
  onStateSnapshot?: ((state: unknown) => void) | undefined
}

export interface GenuiProcessResult {
  value: unknown
  normalized: unknown
  repaired: GenuiSpec | null
  spec: GenuiSpec | null
  errors: string[]
  warnings: unknown[]
  declaredCount: number
  renderedCount: number
  declaredNativeCount: number
  renderedNativeCount: number
  renderedTotalCount: number
}

export declare const GenuiBlock: ComponentType<GenuiBlockProps>
export declare const GenuiActionContext: Context<GenuiActionHandler | undefined>
export declare const ErrorBoundary: ComponentType<{ label?: string; children?: ReactNode }>
export declare function processGenuiSpec(
  value: unknown,
  options?: Record<string, unknown>
): GenuiProcessResult
export declare function isRenderableProcess(processed: GenuiProcessResult): boolean
export declare function setGenuiAssetBase(baseURL: string): void
