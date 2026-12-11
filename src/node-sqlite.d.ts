// 仅供本地 Vitest 测试文件（*.test.ts）使用，插件运行时代码严禁导入 node:* 内置模块。
declare module 'node:sqlite' {
  export type SQLInputValue = null | number | bigint | string | Uint8Array

  export interface StatementResultingChanges {
    changes: number | bigint
    lastInsertRowid: number | bigint
  }

  export interface StatementSync {
    all(...params: SQLInputValue[]): Record<string, unknown>[]
    get(...params: SQLInputValue[]): Record<string, unknown> | undefined
    run(...params: SQLInputValue[]): StatementResultingChanges
  }

  export class DatabaseSync {
    constructor(location: string)
    exec(sql: string): void
    prepare(sql: string): StatementSync
    close(): void
  }
}
