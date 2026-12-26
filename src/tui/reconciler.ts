import { createContext, type ReactNode } from 'react'
import createReconciler from 'react-reconciler'
import { DefaultEventPriority, NoEventPriority } from 'react-reconciler/constants.js'
import { type BoxProps, type CanvasProps, HostNode, type HostType, type TextProps } from './node.ts'

export interface Root {
  node: HostNode
  onCommit: () => void
}

let priority: number = NoEventPriority
const noop = () => {}

interface Host {
  createInstance(type: HostType, props: object): HostNode
  createTextInstance(text: string): never
  appendInitialChild(p: HostNode, c: HostNode): void
  appendChild(p: HostNode, c: HostNode): void
  insertBefore(p: HostNode, c: HostNode, b: HostNode): void
  removeChild(p: HostNode, c: HostNode): void
  appendChildToContainer(r: Root, c: HostNode): void
  insertInContainerBefore(r: Root, c: HostNode, b: HostNode): void
  removeChildFromContainer(r: Root, c: HostNode): void
  commitUpdate(n: HostNode, type: HostType, prev: object, next: object): void
  getPublicInstance(i: HostNode): HostNode
  resetAfterCommit(r: Root): void
  scheduleTimeout(fn: () => void, ms?: number): NodeJS.Timeout
  cancelTimeout(id: NodeJS.Timeout): void
  hideInstance(n: HostNode): void
  unhideInstance(n: HostNode, props: object): void
  setCurrentUpdatePriority(p: number): void
  [other: string]: unknown
}

// The published types lag behind the reconciler (0.34), so the config is checked against the subset above.
const host: Host = {
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  isPrimaryRenderer: true,
  createInstance: (type, props) => new HostNode(type, props),
  createTextInstance: text => {
    throw new Error(`Text must use the <text> element's spans prop: ${JSON.stringify(text.slice(0, 40))}`)
  },
  appendInitialChild: (p, c) => p.insert(c),
  appendChild: (p, c) => p.insert(c),
  insertBefore: (p, c, b) => p.insert(c, b),
  removeChild: (p, c) => {
    p.detach(c)
    c.free()
  },
  appendChildToContainer: (r, c) => r.node.insert(c),
  insertInContainerBefore: (r, c, b) => r.node.insert(c, b),
  removeChildFromContainer: (r, c) => {
    r.node.detach(c)
    c.free()
  },
  clearContainer: noop,
  commitUpdate: (n, _type, _prev, next) => n.update(next),
  finalizeInitialChildren: () => false,
  shouldSetTextContent: () => false,
  getRootHostContext: () => ({}),
  getChildHostContext: (c: object) => c,
  getPublicInstance: i => i,
  prepareForCommit: () => null,
  resetAfterCommit: r => r.onCommit(),
  preparePortalMount: noop,
  scheduleTimeout: (fn, ms) => setTimeout(fn, ms),
  cancelTimeout: id => clearTimeout(id),
  noTimeout: -1,
  supportsMicrotasks: true,
  scheduleMicrotask: queueMicrotask,
  getInstanceFromNode: () => null,
  beforeActiveInstanceBlur: noop,
  afterActiveInstanceBlur: noop,
  prepareScopeUpdate: noop,
  getInstanceFromScope: () => null,
  detachDeletedInstance: noop,
  hideInstance: n => n.update({ ...n.props, hidden: true }),
  unhideInstance: (n, props) => n.update(props),
  NotPendingTransition: null,
  HostTransitionContext: createContext<null>(null),
  setCurrentUpdatePriority: p => {
    priority = p
  },
  getCurrentUpdatePriority: () => priority,
  resolveUpdatePriority: () => priority || DefaultEventPriority,
  resetFormInstance: noop,
  requestPostPaintCallback: noop,
  shouldAttemptEagerTransition: () => false,
  trackSchedulerEvent: noop,
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  maySuspendCommit: () => false,
  maySuspendCommitOnUpdate: () => false,
  maySuspendCommitInSyncRender: () => false,
  preloadInstance: () => true,
  startSuspendingCommit: () => null,
  suspendInstance: noop,
  suspendOnActiveViewTransition: noop,
  waitForCommitToBeReady: () => null,
  getSuspendedCommitReason: () => null,
}
const reconciler = createReconciler(host as never)

export function createRoot(root: Root, onError: (e: unknown) => void) {
  const report = (e: unknown) => onError(e)
  const c = reconciler.createContainer(root, 1, null, false, null, '', report, report, report, noop, null)
  return {
    render: (el: ReactNode) => reconciler.updateContainer(el, c, null, null),
    /** Applies pending updates before returning; used for input so the next frame shows the result. */
    flush: <T>(fn: () => T): T => {
      const r = reconciler.batchedUpdates(fn, undefined) as T
      reconciler.flushSyncWork()
      return r
    },
    unmount: () => {
      reconciler.updateContainerSync(null, c, null, null)
      reconciler.flushSyncWork()
    },
  }
}

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'h-box': BoxProps & { children?: ReactNode; key?: React.Key }
      'h-text': TextProps & { key?: React.Key }
      'h-canvas': CanvasProps & { key?: React.Key }
    }
  }
}
