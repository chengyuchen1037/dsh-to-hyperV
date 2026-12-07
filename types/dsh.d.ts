/**
 * Ambient declarations for DeepSeek Harness host APIs used by dsh-to-hyperv.
 * Real packages are resolved from the host DSH installation at runtime.
 */

declare module '@deepseek-ai/cordis' {
  export class Service {
    constructor(ctx: unknown, name?: string, immediate?: boolean)
  }
}

declare module 'react-dom' {
  import type * as React from 'react'
  export function createPortal(
    children: React.ReactNode,
    container: Element | DocumentFragment,
    key?: string | null,
  ): React.ReactPortal
}

declare module '@deepseek-ai/dsh-environment' {
  export type EnvironmentHandle = string & { readonly __brand?: 'EnvironmentHandle' }
  export function EnvironmentHandle(value: string): EnvironmentHandle

  export interface EnvironmentInfo {
    readonly handle: EnvironmentHandle
    readonly displayName: string
  }

  export interface EnvironmentChannel {
    readonly input: import('node:stream').Readable
    readonly output: import('node:stream').Writable
    readonly security: { readonly kind: 'authenticated-transport' }
    readonly ended: Promise<Error>
    close(): void
  }

  export interface EnvironmentOpenContext {
    readonly signal: AbortSignal
    readonly killGraceMs: number
  }

  export interface EnvironmentTransport {
    open(context: EnvironmentOpenContext): Promise<EnvironmentChannel>
  }
}

declare module '@deepseek-ai/dsh-llm' {
  export interface TextBlock {
    type: 'text'
    text: string
  }
  export type ContentBlock = TextBlock | { type: string; [k: string]: unknown }
  export interface MessageSource {
    kind: string
    form?: 'notice' | string
    summary?: string
    [k: string]: unknown
  }
  export function createUserMessage(input: { content: ContentBlock[]; source: MessageSource }): unknown
  export function boundContextSummary(text: string): string
}

declare namespace Dsh {
  interface SessionHeader {
    id?: string
    title?: string
    cwd?: string
    origin?: string
    parentSession?: string
    parentSessionId?: string
  }

  interface Session {
    readonly id?: string
    readonly title?: string
    readonly header?: SessionHeader
    append(type: string, data: unknown): void
  }

  interface Agent {
    readonly id?: string
    readonly ctx?: Context
    readonly session: Session
    readonly status?: 'idle' | 'running'
    steer?(message: unknown): void
    inject?(message: unknown): void
  }

  interface SessionEvent {
    type: string
    seq?: number
    time?: number
    data?: Record<string, unknown>
  }

  interface ProjectionHandle<S> {
    stateOf(session: Session): S
  }

  interface ToolDefinition {
    readonly name: string
    readonly description?: string
    readonly environment?: 'bound' | 'independent' | 'explicit'
    readonly parameters?: unknown
    execute?: (...args: any[]) => any
    [key: string]: unknown
  }

  interface PromptSectionEntry {
    readonly name: string
    text: string
    interpolate?: boolean
  }

  interface PromptPresentation {
    sections?: PromptSectionEntry[]
    contexts?: PromptSectionEntry[]
    variables?: Record<string, unknown>
    [key: string]: unknown
  }

  interface WebRoute {
    kind: 'exact' | 'prefix'
    path: string
    handler: (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ) => void | Promise<void>
  }

  interface Context {
    logger: {
      info(...args: unknown[]): void
      warn(...args: unknown[]): void
      error?(...args: unknown[]): void
      debug?(...args: unknown[]): void
    }
    effect(fn: () => void | (() => void), label?: string): void
    on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
    get(name: string): any
    inject(names: string[], fn: (ctx: any) => void): void
    environments?: {
      register(
        info: { handle: string; displayName: string },
        transport: {
          open(context: { signal: AbortSignal; killGraceMs: number }): Promise<{
            input: import('node:stream').Readable
            output: import('node:stream').Writable
            security: { kind: 'authenticated-transport' }
            ended: Promise<Error>
            close(): void
          }>
        },
      ): () => void
      list(): ReadonlyArray<{ handle: string; displayName: string }>
    }
    toolEnvironments?: {
      hosts(): ReadonlyArray<{ handle: string; displayName: string; local: boolean }>
      selectionOf(session: Session): { host: string; cwd: string } | undefined
      set(session: Session, target: { host: string; cwd: string } | undefined): Promise<unknown>
    }
    permissionPresets?: {
      set(session: Session, preset: string): Promise<unknown> | void
    }
    subagents?: {
      rootOf?(agent: Agent): Agent | Session | undefined
      parentOf?(agent: Agent): Agent | Session | undefined
      namesOf?(agent: Agent): { self: string; parent?: string }
    }
    agents?: {
      get?(id: string | undefined): Agent | undefined
    }
    sessions?: {
      get?(id: string): Session | undefined
    }
    sessionProjections?: {
      register<S>(def: unknown): Promise<ProjectionHandle<S>>
    }
    systemPrompt?: {
      getContextOrder?(name: string): number
      section(def: { name: string; order?: number; interpolate?: boolean; text: (ctx: any) => string }): () => void
      context?(def: {
        name: string
        order?: number
        required?: boolean
        interpolate?: boolean
        text: string | ((ctx: any) => string)
      }): () => void
    }
    tools?: {
      register(def: ToolDefinition): () => void
      restrict?(filter: { allow?: string[]; deny?: string[] }): () => void
      guard?(fn: (exec: any) => unknown): () => void
      getAll?(scope?: unknown): readonly ToolDefinition[]
    }
    workingDirectory?: {
      get(session?: Session): string
      environment?(session?: Session): { host: string; cwd: string } | undefined
    }
    webServer?: {
      register(route: WebRoute): () => void
    }
    connection?: {
      requestRejection(req: import('node:http').IncomingMessage): number | undefined
    }
    commands?: {
      register(def: unknown): () => void
    }
  }
}
