import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { MESSAGES } from '.'
import { UI_LANGUAGES } from '../../core/ui-language'
import { KOREAN_CATALOG_LATIN, latinWords } from '../test/korean-latin'

/** The catalog's own tags, not text anyone reads. */
const TAG_FIELDS = new Set(['locale', 'dateLocales'])

const HERE = (import.meta as unknown as { dirname?: string }).dirname
const MESSAGES_DIR = HERE ? join(HERE, 'messages') : join(process.cwd(), 'src', 'i18n', 'messages')

/**
 * What each parameter of a message function is tried with. `['§']` reads as `§` whichever way a function
 * uses it — interpolated, joined as a list — and the rest steer the branches a single stand-in never
 * reaches: `count === 1`, a zero, a flag like `complete ? '' : 'at least '`. Falsy and truthy without
 * `true`/`false`, whose own Latin letters would land in the output and read as untranslated English.
 * Every combination is tried, so a branch that depends on two arguments at once is reached too.
 */
const STAND_INS: readonly unknown[] = [['§'], 0, 1, 2, '']

function combinations(arity: number): unknown[][] {
  return arity === 0
    ? [[]]
    : combinations(arity - 1).flatMap((rest) => STAND_INS.map((standIn) => [standIn, ...rest]))
}

/**
 * Every piece of text a catalog can produce, with its path. A message function contributes one text per
 * distinct output across the stand-in combinations; a combination a parameter cannot take (a number
 * where a list is joined) throws and is skipped. A function no combination can call yields `undefined`,
 * which the coverage test below refuses — a function this walk cannot call is a function it cannot read.
 */
function catalogTexts(value: unknown, path: string): [string, string | undefined][] {
  if (typeof value === 'string') return [[path, value]]
  if (typeof value === 'function') {
    const outputs = new Set<string>()
    for (const args of combinations(Math.max(1, value.length))) {
      try {
        outputs.add(String((value as (...args: unknown[]) => unknown)(...args)))
      } catch {
        // A shape this parameter cannot take; another combination reaches the same words.
      }
    }
    return outputs.size === 0 ? [[`${path}()`, undefined]] : [...outputs].map((output) => [`${path}()`, output])
  }
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([key]) => path !== 'ko' || !TAG_FIELDS.has(key))
      .flatMap(([key, entry]) => catalogTexts(entry, `${path}.${key}`))
  }
  return []
}

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
])

/**
 * A literal that is compared against rather than shown: `state === 'open'` matches GitHub's own value,
 * and a `case` label does the same. Every other literal in a translation is text that can reach a screen.
 */
function isComparedAgainst(node: ts.Node): boolean {
  const parent = node.parent
  if (ts.isCaseClause(parent)) return parent.expression === node
  return ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind)
}

/**
 * Every text a non-English catalog spells out in its source, in whichever branch it sits — read from the
 * syntax, so a branch no stand-in reaches is read all the same. Template literals contribute the words
 * they write around their substitutions; the substitutions themselves are the arguments.
 */
function literalTexts(file: string, text: string): [string, string][] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const translations = new Set<string>(UI_LANGUAGES.filter((language) => language !== 'en'))
  const found: [string, string][] = []
  const at = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`

  function collect(node: ts.Node) {
    if (ts.isPropertyAssignment(node)) {
      // The key is a name, not text; only its value is read.
      collect(node.initializer)
      return
    }
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && !isComparedAgainst(node)) {
      found.push([at(node), node.text])
    } else if (ts.isTemplateExpression(node)) {
      found.push([at(node), node.head.text])
      for (const span of node.templateSpans) found.push([at(span), span.literal.text])
    }
    ts.forEachChild(node, collect)
  }

  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      const name = ts.isIdentifier(declaration.name) ? declaration.name.text : ''
      if (translations.has(name) && declaration.initializer) collect(declaration.initializer)
    }
  }
  return found
}

function sourceTexts(file: string): [string, string][] {
  return literalTexts(file, readFileSync(join(MESSAGES_DIR, file), 'utf-8'))
}

describe('the Korean catalog', () => {
  const texts = catalogTexts(MESSAGES.ko, 'ko')
  const files = readdirSync(MESSAGES_DIR).filter((file) => file.endsWith('.ts') && !file.includes('.test.'))
  const literals = files.flatMap(sourceTexts)

  it('reaches every message, strings and functions alike, in every branch', () => {
    // A walk that found nothing would pass the next test forever.
    expect(texts.length).toBeGreaterThan(150)
    expect(texts.some(([path]) => path === 'ko.common.activeCount()')).toBe(true)
    // A function no stand-in combination could call would be read by neither half of this test's walk.
    expect(texts.filter(([, text]) => text === undefined).map(([path]) => path)).toEqual([])
    // Both sides of a conditional: the "complete" and "lower bound" wordings are different texts.
    const omitted = texts
      .filter(([path]) => path === 'ko.commitGraph.omittedBranches()')
      .map(([, text]) => text)
    expect(omitted.some((text) => text?.includes('최소'))).toBe(true)
    expect(omitted.some((text) => !text?.includes('최소'))).toBe(true)
    // And the source walk read every module, including literals no call reaches.
    expect(new Set(literals.map(([at]) => at.split(':')[0]))).toEqual(new Set(files))
    expect(literals.some(([, text]) => text === '열림')).toBe(true)
  })

  it('leaves no English untranslated, in any output or any literal', () => {
    const untranslated = [...texts, ...literals].flatMap(([path, text]) =>
      latinWords(text ?? '')
        .filter((word) => !KOREAN_CATALOG_LATIN.has(word))
        .map((word) => `${path}: ${word}`),
    )
    expect(untranslated).toEqual([])
  })

  it('still uses every Latin word it is allowed', () => {
    const used = new Set(texts.flatMap(([, text]) => latinWords(text ?? '')))
    expect([...KOREAN_CATALOG_LATIN].filter((word) => !used.has(word))).toEqual([])
  })

  it('reads a literal hidden in a branch, and leaves a compared one alone', () => {
    // What the source walk above depends on: English in a branch no call takes is found, a value compared
    // against is not, a key is a name, and English's own catalog is not a translation.
    const fixture = [
      "const en = { a: (n: number) => (n === 1 ? 'one' : 'many') }",
      "const ko: typeof en = { 'key name': (n) => (n === 1 ? '하나' : `${n}개 left`),",
      "  b: (s: string) => s === 'open' }",
    ].join('\n')
    expect(literalTexts('fixture.ts', fixture).map(([, text]) => text)).toEqual(['하나', '', '개 left'])
  })
})
