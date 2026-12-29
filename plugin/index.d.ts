import type { Context } from '@deepseek-ai/cordis'

export declare const name: 'dsh-ptc-incremental'
export declare const inject: string[]
export interface Config {
  /** Number of stable groups. Set to 0 to drain old sections before removal. */
  /** Default true. Set false to group the initial SDK immediately. */
  adaptive?: boolean
  groups?: 0 | 8 | 16 | 32
}
export declare function apply(ctx: Context, config?: Config): void
