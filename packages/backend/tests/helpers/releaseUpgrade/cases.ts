// RFC-398 §7.5/§7.8: explicit executed cases; adding a release requires a shard entry.
// RFC-749: a build from the floor on comes up; the newest build of each format before it is refused.
export const matrixCases = [
  {
    id: '55-v0_19_2-sqlite',
    representative: 'v0.19.2',
    buildKey: 'sha256:67261e3bac9874106f8c19fbf0c43d02fc63ebc7582a7c27942b146d803a7425',
    tags: ['v0.19.2'],
    provider: 'sqlite',
  },
  {
    id: '55-v0_19_2-postgresql',
    representative: 'v0.19.2',
    buildKey: 'sha256:67261e3bac9874106f8c19fbf0c43d02fc63ebc7582a7c27942b146d803a7425',
    tags: ['v0.19.2'],
    provider: 'postgresql',
  },
  {
    id: '56-v0_19_3-sqlite',
    representative: 'v0.19.3',
    buildKey: 'sha256:2b14ddbad88413869775142c9a0d8eefd48c4d0c19639086e2badaf5dae8ac28',
    tags: ['v0.19.3'],
    provider: 'sqlite',
  },
  {
    id: '56-v0_19_3-postgresql',
    representative: 'v0.19.3',
    buildKey: 'sha256:2b14ddbad88413869775142c9a0d8eefd48c4d0c19639086e2badaf5dae8ac28',
    tags: ['v0.19.3'],
    provider: 'postgresql',
  },
  {
    id: '57-v0_20_0-sqlite',
    representative: 'v0.20.0',
    buildKey: 'sha256:dbdbde6fdd6d69bb829f32f1794bb32e82cfc6b5e290f334a296eb3cb164fc02',
    tags: ['v0.20.0', 'v0.20.1'],
    provider: 'sqlite',
  },
  {
    id: '57-v0_20_0-postgresql',
    representative: 'v0.20.0',
    buildKey: 'sha256:dbdbde6fdd6d69bb829f32f1794bb32e82cfc6b5e290f334a296eb3cb164fc02',
    tags: ['v0.20.0', 'v0.20.1'],
    provider: 'postgresql',
  },
] as const
