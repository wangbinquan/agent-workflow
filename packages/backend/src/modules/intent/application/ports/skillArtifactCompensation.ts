// RFC-355 T6（RFC-294 W4-E4a）—— intent 的 apply 恢复路径需要的**技能工件补偿能力**。
//
// intent 的 `ArtifactLifecycle` 负责「这次 apply 没走完，把已经落地的工件补偿掉 / 前滚完成」。
// 编排是 intent 的，但**被补偿的东西是 resource-catalog 的**：技能的暂存目录、版本目录、boot 校验标记。
// intent 只声明它要的这几件事，实现由 resource-catalog 提供、bootstrap 注入
// （形态与 RFC-353 给 memory / RC 落 participant 一致）。

/** 恢复路径要的技能工件原语（目录 swap + 内容哈希 + 路径解析）。 */
export interface SkillArtifactCompensation {
  cleanupOpDirs(liveDirectory: string, operationId: string): void
  opCandidateDir(liveDirectory: string, operationId: string): string
  opStagedDir(liveDirectory: string, operationId: string): string
  swapInStaged(liveDirectory: string, operationId: string): void
  hashRegularFileTree(directory: string): string
  skillFilesAbs(appHome: string, skillId: string): string
  skillVersionAbs(appHome: string, skillId: string, version: number): string
  markSkillBootVerified(skillId: string): void
}
