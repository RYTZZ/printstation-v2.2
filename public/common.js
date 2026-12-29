const $ = id => document.getElementById(id)
const el = (tag, props) => Object.assign(document.createElement(tag), props)
const store = (k, v) => { try { return v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v) } catch { return null } }
let audio, sound = store('sound') === 'on'
const beep = (f = 660) => {
  audio ||= new AudioContext()
  const o = audio.createOscillator(), g = audio.createGain()
  o.frequency.value = f
  g.gain.value = 0.05
  o.connect(g).connect(audio.destination)
  o.start()
  o.stop(audio.currentTime + 0.08)
}
document.documentElement.dataset.theme = store('theme') || 'blue'
const bar = el('nav', {})
const theme = el('select', { ariaLabel: 'Theme' })
theme.append(...['blue', 'black', 'green', 'white'].map(t => new Option(t[0].toUpperCase() + t.slice(1), t)))
theme.value = document.documentElement.dataset.theme
theme.onchange = () => { document.documentElement.dataset.theme = theme.value; store('theme', theme.value) }
const toggle = el('button', {})
const label = () => toggle.textContent = sound ? 'Sounds on' : 'Sounds off'
toggle.onclick = () => { sound = !sound; store('sound', sound ? 'on' : 'off'); label() }
label()
if (!document.body.classList.contains('customer-ui')) {
  bar.append(theme, toggle)
  document.querySelector('main').prepend(bar)
}
document.addEventListener('pointerover', e => { if (sound && e.target.closest('button') && navigator.userActivation?.hasBeenActive) beep() })
const request = async (url, options = {}, tries = options.method ? 1 : 3) => {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(90000) })
  } catch {
    if (tries > 1) { await new Promise(r => setTimeout(r, 1500)); return request(url, options, tries - 1) }
    throw new Error('Cannot reach the shop computer. Check your internet or Wi-Fi, then try again.')
  }
}
const busy = async (button, task) => {
  button.disabled = true
  button.classList.add('busy')
  try { await task() } finally { button.disabled = false; button.classList.remove('busy') }
}
const toast = text => {
  if (!text) return
  let box = $('toasts')
  if (!box) document.body.append(box = el('div', { id: 'toasts', role: 'status' }))
  if ([...box.children].some(t => t.textContent === text)) return
  const item = el('div', { textContent: text })
  box.append(item)
  setTimeout(() => item.remove(), 5000)
}
const credit = el('footer', { className: 'ps-footer' })
credit.append(el('span', { textContent: 'PRINTSTATION v2.2 · ' }), el('strong', { textContent: 'NOVARIX Technologies, Inc.' }))
document.querySelector('main').append(credit)
