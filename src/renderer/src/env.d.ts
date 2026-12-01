/// <reference types="vite/client" />

import type { DevDockApi } from '../../shared/types'

declare global {
  interface Window {
    api: DevDockApi
  }
}

export {}