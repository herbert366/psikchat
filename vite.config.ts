import { defineConfig, type Plugin } from 'vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import ts from 'typescript'
import { readFileSync } from 'node:fs'

const palette = new URL('./src/theme.css', import.meta.url)
const tokens = new Set(Array.from(readFileSync(palette, 'utf8').matchAll(/(--[a-z-]+)\s*:/g), m => m[1]))
const svgPaint = /^(currentColor|none|inherit)$/
const reserved = new Set(['color', 'fill', 'stroke'])
function componentColors(): Plugin {
  return { name: 'psyk-theme-jsx', enforce: 'pre', transform(code, id) {
    if (!/[/\\]src[/\\].*\.tsx$/.test(id)) return
    const src = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const walk = (node: ts.Node) => {
      if (ts.isJsxAttribute(node)) {
        const key = node.name.getText(src)
        if (key === 'style' || (reserved.has(key) && (!node.initializer || !ts.isStringLiteral(node.initializer) || !svgPaint.test(node.initializer.text)))) {
          const {line} = src.getLineAndCharacterOfPosition(node.getStart())
          this.error(`${id}:${line+1}: ${key} must use a shared CSS theme role or SVG currentColor`)
        }
      }
      ts.forEachChild(node, walk)
    }
    walk(src)
  } }
}

export default defineConfig({
  plugins: [componentColors(), react(), babel({ presets: [reactCompilerPreset()] })],
  css: { postcss: { plugins: [{
    postcssPlugin: 'psyk-theme-css',
    Declaration(decl) {
      const source = decl.source?.input.file?.replaceAll('\\', '/')
      if (!source?.includes('/src/') || source.endsWith('/src/theme.css')) return
      if (tokens.has(decl.prop)) throw decl.error('Only theme.css may define a shared color role')
      if (!/^(?:color|accent-color|caret-color|fill|stroke|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|block(?:-start|-end)?|inline(?:-start|-end)?))?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|scrollbar-color|text-decoration-color|-webkit-text-fill-color)$/.test(decl.prop)) return
      const rest = decl.value.replace(/var\((--[a-z-]+)\)/g, (match, key) => tokens.has(key) ? '' : match)
        .replace(/\b(?:none|inherit|initial|unset|revert|transparent|currentColor|solid|dashed|dotted|double|auto|inset|outset|hidden)\b/gi, '')
        .replace(/-?(?:\d*\.)?\d+(?:px|rem|em|%)?/g, '')
      if (/[^\s,/]/.test(rest)) throw decl.error(`Use a role from theme.css for "${decl.prop}": ${decl.value}`)
    }
  }] } },
})
