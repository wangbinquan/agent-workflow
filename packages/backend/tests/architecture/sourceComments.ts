// The comments of a parsed source file, for guards that read what comments say.
//
// A bare `ts.createScanner` does not know where a regular expression, a template string or JSX text begins: it reads `/`
// and `}` as operators, loses its place there and takes the rest of the line, or of the file, for something else. The
// parser knows these places. They are skipped here, and between them the plain scanner is right.

import ts from 'typescript'

export interface SourceComment {
  readonly start: number
  readonly end: number
  readonly text: string
}

export function sourceComments(source: ts.SourceFile): SourceComment[] {
  const opaque: [number, number][] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isRegularExpressionLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      opaque.push([node.getStart(source), node.end])
    } else if (ts.isJsxText(node)) {
      opaque.push([node.pos, node.end])
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  opaque.sort((left, right) => left[0] - right[0])

  const comments: SourceComment[] = []
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard)
  const scan = (from: number, to: number): void => {
    if (to <= from) return
    scanner.setText(source.text, from, to - from)
    for (
      let token = scanner.scan();
      token !== ts.SyntaxKind.EndOfFileToken;
      token = scanner.scan()
    ) {
      if (
        token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia
      ) {
        const start = scanner.getTokenStart()
        comments.push({ start, end: scanner.getTokenEnd(), text: scanner.getTokenText() })
      }
    }
  }
  let from = 0
  for (const [start, end] of opaque) {
    scan(from, start)
    from = end
  }
  scan(from, source.text.length)
  return comments
}
