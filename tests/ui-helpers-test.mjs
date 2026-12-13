/**
 * 客户端静态检查：client.js 里用到的局部辅助函数必须真的定义在这个文件里。
 *
 * 1.1.2 的教训：UpdateBar 调了 fill(...)，而 fill 只存在于系统监控那一份 client.js。
 * 工作区迁移渲染到那一块就 ReferenceError，主区域白屏、侧栏却是好的。
 * node --check 看不出这种问题，这里用静态匹配兜住。
 */
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const failures = []
const notes = []
const check = (name, ok, detail = '') => {
  if (ok) notes.push(`ok   ${name}${detail ? ` — ${detail}` : ''}`)
  else failures.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
}

const helpers = ['fill', 't', 'request', 'clockOf', 'formatBytes', 'formatClock', 'apply']
const uses = (name) => (source.match(new RegExp(`[^.\\w]${name}\\(`, 'g')) ?? []).length
// `fill: 'none'`（SVG 属性）不算定义，所以要区分声明与对象字面量里的字符串值。
const defines = (name) => new RegExp(
  `(function\\s+${name}\\s*\\(`
  + `|(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?\\(`
  + `|\\b${name}\\s*:\\s*(?:async\\s*)?function`
  + `|\\b${name}\\s*:\\s*\\([^)]*\\)\\s*=>)`,
).test(source)

for (const name of helpers) {
  const count = uses(name)
  if (count === 0) continue
  check(`${name}() 有定义（调用了 ${count} 次）`, defines(name))
}

check('h() 来自 React.createElement', /const h = React\.createElement/.test(source))
check('通过 __ModuleLoader__ 注册', /window\.__ModuleLoader__\.load\(/.test(source))
check('侧栏槽位注册存在', /sidebar\.panellist/.test(source))
check('main 槽位注册存在', /slots\.inject\('main'/.test(source))

for (const note of notes) console.log(note)
console.log('')
for (const failure of failures) console.log(failure)
console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`} (${notes.length} ok)`)
process.exitCode = failures.length === 0 ? 0 : 1
