// RFC-635 C1: LPT weighted shard sequencer for Vitest 4.
// Balances shards across `--shard=N/M` using historical `.github/frontend-test-timings.json`
// (or project-category + file-size estimates) while preserving exact `--sequence.shuffle`
// deterministic seeded shuffling in `sort()`.
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import {
  assignWeightedShards,
  deterministicShuffle,
  estimateFrontendTestWeight,
  shardWeightedSpecs,
  sortWeightedSpecs,
  type WeightedShardItem,
} from './weightedShardLogic'

export {
  assignWeightedShards,
  deterministicShuffle,
  estimateFrontendTestWeight,
  type WeightedShardItem,
}

export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    return shardWeightedSpecs(files, this.ctx.config.root, this.ctx.config.shard)
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shuffled = sortWeightedSpecs(files, this.ctx.config.sequence)
    if (shuffled !== null) return shuffled
    return super.sort(files)
  }
}
