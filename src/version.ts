declare const __VERSION__: string
/** Injected by the build; tests run from source. */
export const VERSION: string = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev'
