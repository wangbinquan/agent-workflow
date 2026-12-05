/**
 * RFC-638（RFC-294 S14 第一步）—— 备份前的仓库凭据封存闸门。
 *
 * 闸门本身归 source-control（封存与解封、缓存仓库的表）；本模块只声明备份要调的这一个动作，bootstrap 交入
 * source-control 的参与者（结构上满足）。此前这里直接取 source-control 的 public 类型，是一条越 DAG 的 offered 边。
 */
export interface RepositoryBackupPreparation {
  prepare(input?: { readonly blockOnCredentialedPath?: boolean }): Promise<{
    readonly sealed: number
    readonly linked: number
    readonly scrubbed: number
  }>
}
