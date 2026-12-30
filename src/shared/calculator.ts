// A full phone number or date without spaces is a search, even though it reads as arithmetic.
const PHONE = /^(?:\+?\d{1,3}-)?\(?\d{3}\)?-\d{3}-\d{4}$/
const DATE = /^(?:(?:19|20)\d\d([-/])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])([-/])(?:0?[1-9]|[12]\d|3[01])\2(?:19|20)\d\d)$/

/** Only arithmetic. The address field can contain untrusted pasted text. */
export function calculate(input: string): string | undefined {
  if (!input || input.length > 160 || !/^[0-9+*/^().%=×÷−\s-]+$/.test(input) || PHONE.test(input.trim()) || DATE.test(input.trim())) return
  const text = input.trim().replace(/=$/, '').replaceAll('×', '*').replaceAll('÷', '/').replaceAll('−', '-')
  const tokens = text.match(/(?:\d+(?:\.\d*)?|\.\d+)|[^\s]/g)
  if (!tokens || tokens.length > 80) return
  let i = 0
  let operated = false
  const priority: Record<string, number> = { '+': 1, '-': 1, '*': 2, '/': 2, '^': 3 }
  const read = (min: number): number => {
    const token = tokens[i++]
    let value: number
    if (token === '(') {
      value = read(1)
      if (tokens[i++] !== ')') return NaN
    } else if (token === '-' || token === '+') value = (token === '-' ? -1 : 1) * read(3)
    else value = Number(token)
    if (tokens[i] === '%') {
      operated = true
      value /= 100
      i++
    }
    while (priority[tokens[i]] >= min) {
      const operator = tokens[i++]
      const rhs = read(priority[operator] + (operator === '^' ? 0 : 1))
      operated = true
      if (operator === '+' || operator === '-') {
        // Close values cancel and leave rounding noise that the final precision cannot hide.
        const digits = 14 - Math.floor(Math.log10(Math.max(Math.abs(value), Math.abs(rhs))))
        value = operator === '+' ? value + rhs : value - rhs
        if (digits >= 0 && digits <= 100) value = Number(value.toFixed(digits))
      } else if (operator === '*') value *= rhs
      else if (operator === '/') value /= rhs
      else value **= rhs
    }
    return value
  }
  const answer = read(1)
  if (!operated || !Number.isFinite(answer) || i !== tokens.length || (Number.isInteger(answer) && !Number.isSafeInteger(answer))) return
  return String(Number.isInteger(answer) ? answer : Number(answer.toPrecision(14)))
}
