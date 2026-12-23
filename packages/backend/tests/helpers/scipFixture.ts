// Mints SCIP indexes for tests, in code (no committed binaries). The message below is written from scip.proto on its own:
// a wrong field number in the production reader (`domain/deep/scip.ts`) then shows, which it would not if both sides
// shared one definition.
import protobuf from 'protobufjs'
import type { ScipDocument } from '@/modules/workspace-insight/domain/deep/scip'

// Field numbers of https://github.com/sourcegraph/scip: Index.documents = 2; Document.relative_path = 1,
// occurrences = 2; Occurrence.range = 1, symbol = 2, symbol_roles = 3. SymbolRole.Definition = 0x1.
const INDEX = protobuf
  .parse(
    `
syntax = "proto3";
message Index { repeated Document documents = 2; }
message Document { string relative_path = 1; repeated Occurrence occurrences = 2; }
message Occurrence { repeated int32 range = 1; string symbol = 2; int32 symbol_roles = 3; }
`,
  )
  .root.lookupType('Index')

export function encodeScipFixture(documents: ScipDocument[]): Uint8Array {
  return INDEX.encode(
    INDEX.fromObject({
      documents: documents.map((document) => ({
        relativePath: document.relativePath,
        occurrences: document.occurrences.map(({ range, symbol, isDefinition }) => ({
          range,
          symbol,
          symbolRoles: isDefinition ? 0x1 : 0,
        })),
      })),
    }),
  ).finish()
}
