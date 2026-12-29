const express = require('express'), multer = require('multer'), QRCode = require('qrcode'), writeXlsx = require('write-excel-file/node')
const { PDFDocument } = require('pdf-lib'), printer = require('pdf-to-printer')
const { execFile, spawn } = require('child_process')
const crypto = require('crypto'), os = require('os'), fs = require('fs'), path = require('path')
const license = require('./license')

const PORT = process.env.PORT || 3000
const DATA_DIR = process.env.PRINTSTATION_DATA_DIR || path.join(__dirname, 'data')
const FILES = path.join(DATA_DIR, 'files'), DB = path.join(DATA_DIR, 'db.json')
fs.mkdirSync(FILES, { recursive: true })
const LOG = path.join(DATA_DIR, 'printstation.log')
const writeLog = (...a) => {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 2000000) fs.renameSync(LOG, LOG + '.old')
    fs.appendFileSync(LOG, new Date().toISOString() + ' ' + a.map(String).join(' ') + '\n')
  } catch {}
}
for (const k of ['log', 'error']) { const orig = console[k].bind(console); console[k] = (...a) => { orig(...a); writeLog(k.toUpperCase(), ...a) } }
process.on('uncaughtException', e => console.error('Uncaught exception:', e.stack || e))
process.on('unhandledRejection', e => console.error('Unhandled rejection:', (e && e.stack) || e))
const old = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {}
const db = {
  settings: { shop: 'PrintStation', pin: '', auto: false, online: false, profiles: 'Plain paper | | 3 | 10\nGlossy photo, best quality | | 20 | 30\nMatte photo | | 15 | 25\nPremium photo | | 25 | 40', services: 'Lamination | 20', ...old.settings },
  jobs: old.jobs || [], inbox: old.inbox || [], shared: old.shared || [], cleanupLogs: old.cleanupLogs || [],
  license: old.license || { trialStart: new Date().toISOString(), key: '', lastSeen: new Date().toISOString() }
}
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(String(pw), salt, 32).toString('hex')
const checkPw = (pw, stored) => {
  if (!stored || typeof pw !== 'string' || !pw) return false
  const [salt, hash] = stored.split(':')
  const a = Buffer.from(hash || '', 'hex'), b = crypto.scryptSync(pw, salt || '', 32)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
if (db.settings.password) { db.settings.passwordHash = hashPw(db.settings.password); db.settings.setupDone = true }
delete db.settings.password
const publicSettings = () => { const { passwordHash, setupDone, ...rest } = db.settings; return rest }
const save = () => { fs.writeFileSync(DB + '.tmp', JSON.stringify(db, null, 2)); fs.renameSync(DB + '.tmp', DB) }
save()
const rows = text => text.split('\n').map(l => l.split('|').map(s => s.trim())).filter(r => r[0])
const profiles = () => rows(db.settings.profiles).map(([name, device, bw, color, sp]) => {
  let sizePrices = null
  if (sp) { try { sizePrices = JSON.parse(sp) } catch {} }
  return { name, device, bw: Number(bw) || 0, color: Number(color) || 0, sizePrices }
})
const services = () => rows(db.settings.services).map(([name, price]) => ({ name, price: Number(price) || 0 }))
const utf = s => Buffer.from(s, 'latin1').toString('utf8')
const where = f => path.join(FILES, path.basename(f))
const PAPERS = ['A4', 'A5', 'A6', 'Letter', 'Legal', '4R', '5R', 'Custom']
let tunnel = '', child, note = 'Off', queue = Promise.resolve()
db.jobs.forEach(j => { if (j.status === 'printing') j.status = 'failed' })
const fails = new Map()
const who = req => req.get('cf-connecting-ip') || req.ip
const blocked = req => {
  const now = Date.now(), f = fails.get(who(req))
  if (fails.size > 500) for (const [k, v] of fails) if (now - v.t >= 60000) fails.delete(k)
  return f && f.n >= 10 && now - f.t < 60000
}
const miss = req => { const f = fails.get(who(req)); fails.set(who(req), f && Date.now() - f.t < 60000 ? { n: f.n + 1, t: f.t } : { n: 1, t: Date.now() }) }
const findCloudflared = () => {
  const e = process.env, name = 'cloudflared.exe'
  const winget = path.join(e.LOCALAPPDATA || '', 'Microsoft', 'WinGet')
  let packages = []
  try { packages = fs.readdirSync(path.join(winget, 'Packages')).filter(d => d.startsWith('Cloudflare.cloudflared')).map(d => path.join(winget, 'Packages', d)) } catch {}
  const dirs = [__dirname, ...(e.PATH || '').split(path.delimiter), path.join(e['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared'), path.join(e.ProgramFiles || 'C:\\Program Files', 'cloudflared'), path.join(winget, 'Links'), ...packages]
  return e.CLOUDFLARED || dirs.filter(Boolean).flatMap(d => [path.join(d, name), path.join(d, 'cloudflared-windows-amd64.exe')]).find(f => fs.existsSync(f)) || 'cloudflared'
}
const tunnelSync = () => {
  if (!db.settings.online) { child?.kill(); child = null; tunnel = ''; note = 'Off'; return }
  if (child) return
  const bin = findCloudflared()
  console.log('Starting tunnel with ' + bin)
  const proc = child = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${PORT}`])
  let log = ''
  note = 'Connecting…'
  proc.on('error', () => { if (child === proc) { child = null; note = 'cloudflared was not found. Phones on mobile data cannot connect.'; setTimeout(tunnelSync, 15000) } })
  proc.stderr.on('data', d => {
    log = (log + d).slice(-4000)
    const found = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)
    if (child !== proc) return
    if (found && found[0] !== tunnel) { tunnel = found[0]; console.log('Public address: ' + tunnel) }
    const text = String(d)
    if (/Registered tunnel connection/.test(text)) note = 'Online'
    else if (/Lost connection|Connection terminated|Unable to establish|Failed to dial/i.test(text)) note = 'Disconnected. Reconnecting…'
  })
  proc.on('exit', () => {
    if (child !== proc) return
    child = null
    tunnel = ''
    note = 'Internet connection lost. Retrying…'
    setTimeout(tunnelSync, 10000)
  })
}
process.on('exit', () => child?.kill())
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit())

const app = express()
app.disable('x-powered-by')
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()')
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'self'")
  next()
})
app.use(express.json({ limit: '5mb' }))
app.use(express.static(path.join(__dirname, 'public')))
const upload = multer({ dest: FILES, limits: { fileSize: 25 * 1024 * 1024 } })
const sid = req => { const s = String(req.get('x-session') || ''); return /^[a-f0-9]{32}$/.test(s) ? s : '' }
const needLicense = (req, res, next) => license.status(db.license).state === 'expired' ? res.status(402).json({ error: 'This print station is not activated. Please ask the shop staff.' }) : next()
const MAGIC = { '.pdf': [[0x25, 0x50, 0x44, 0x46]], '.jpg': [[0xFF, 0xD8, 0xFF]], '.jpeg': [[0xFF, 0xD8, 0xFF]], '.png': [[0x89, 0x50, 0x4E, 0x47]], '.docx': [[0x50, 0x4B, 0x03, 0x04]], '.doc': [[0xD0, 0xCF, 0x11, 0xE0]] }
const sniff = (file, ext) => {
  const sigs = MAGIC[ext]
  if (!sigs) return false
  const fd = fs.openSync(file, 'r'), b = Buffer.alloc(4)
  try { fs.readSync(fd, b, 0, 4, 0) } finally { fs.closeSync(fd) }
  return sigs.some(s => s.every((v, i) => b[i] === v))
}
const BLOCKED_EXT = ['.exe', '.bat', '.cmd', '.com', '.msi', '.ps1', '.vbs', '.js', '.jar', '.scr', '.lnk', '.dll']
const SOFFICE_PATHS = [process.env.SOFFICE, 'C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe'].filter(Boolean)
const findSoffice = () => SOFFICE_PATHS.find(p => fs.existsSync(p))
const sofficePath = () => { const p = findSoffice(); if (!p) throw new Error('word'); return p }
const pin = (req, res, next) => {
  if (!db.settings.pin) return next()
  if (blocked(req)) return res.status(429).json({ error: 'Too many wrong tries. Wait one minute.' })
  if (req.get('x-pin') === db.settings.pin) return next()
  miss(req)
  res.status(401).json({ error: 'Enter the correct shop password.' })
}
app.get('/api/health', (req, res) => res.json({ ok: true }))

app.get('/api/info', (req, res) => res.json({ shop: db.settings.shop, locked: !!db.settings.pin, profiles: profiles(), services: services(), brand: { logo: db.settings.brandLogo || '', accent: db.settings.brandAccent || '' }, pay: (db.settings.payNote || db.settings.payQr) ? { note: db.settings.payNote || '', qr: db.settings.payQr || '' } : null, word: !!findSoffice(), licensed: license.status(db.license).state !== 'expired' }))

const toPdf = async (file, ext, w, h) => {
  const out = file + '.pdf'
  if (ext === '.pdf') fs.renameSync(file, out)
  else if (['.jpg', '.jpeg', '.png'].includes(ext)) {
    const doc = await PDFDocument.create(), bytes = fs.readFileSync(file)
    const img = ext === '.png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes)
    const size = [w, h].map(v => Math.min(1000, Math.max(50, Number(v) || 210)) * 72 / 25.4)
    doc.addPage(size).drawImage(img, { x: 0, y: 0, width: size[0], height: size[1] })
    fs.writeFileSync(out, await doc.save())
    fs.unlinkSync(file)
  } else if (['.doc', '.docx'].includes(ext)) {
    await new Promise((ok, no) => execFile(sofficePath(), ['--headless', '--convert-to', 'pdf', '--outdir', FILES, file], { timeout: 60000 }, e => e ? no(e) : ok()))
    fs.unlinkSync(file)
  } else throw new Error('type')
  return out
}

const ID_PRESETS = { '1x1': [25.4, 25.4], '2x2': [50.8, 50.8], passport: [35, 45] }
const PAPER_MM = { A4: [210, 297], A5: [148, 210], A6: [105, 148], Letter: [215.9, 279.4], Legal: [215.9, 355.6], '4R': [101.6, 152.4], '5R': [127, 177.8] }

app.post('/api/id-photo', needLicense, pin, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a photo first.' })
  const name = utf(req.file.originalname), ext = path.extname(name).toLowerCase()
  if (!['.jpg', '.jpeg', '.png'].includes(ext) || !sniff(req.file.path, ext)) {
    fs.rmSync(req.file.path, { force: true })
    return res.status(400).json({ error: 'Upload a valid JPG or PNG photo.' })
  }
  const preset = String(req.body.preset || '2x2')
  const dims = ID_PRESETS[preset] || [Math.min(150, Math.max(15, Number(req.body.wMm) || 50.8)), Math.min(150, Math.max(15, Number(req.body.hMm) || 50.8))]
  const paper = PAPER_MM[req.body.paper] ? req.body.paper : 'A4'
  const countReq = Math.min(100, Math.max(1, parseInt(req.body.count, 10) || 4))
  try {
    const mm2pt = v => v * 72 / 25.4
    const [pw, ph] = PAPER_MM[paper].map(mm2pt), [iw, ih] = dims.map(mm2pt)
    const margin = mm2pt(6), gap = mm2pt(3)
    const cols = Math.max(1, Math.floor((pw - 2 * margin + gap) / (iw + gap)))
    const rows = Math.max(1, Math.floor((ph - 2 * margin + gap) / (ih + gap)))
    const perSheet = cols * rows
    const doc = await PDFDocument.create(), bytes = fs.readFileSync(req.file.path)
    const img = ext === '.png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes)
    let left = countReq
    while (left > 0) {
      const n = Math.min(left, perSheet), page = doc.addPage([pw, ph])
      const usedCols = Math.min(n, cols), usedRows = Math.ceil(n / cols)
      const startX = (pw - (usedCols * iw + (usedCols - 1) * gap)) / 2
      const startY = (ph + (usedRows * ih + (usedRows - 1) * gap)) / 2 - ih
      for (let i = 0; i < n; i++) {
        const c = i % cols, r = Math.floor(i / cols)
        page.drawImage(img, { x: startX + c * (iw + gap), y: startY - r * (ih + gap), width: iw, height: ih })
      }
      left -= n
    }
    const outName = crypto.randomUUID() + '.pdf'
    fs.writeFileSync(where(outName), await doc.save())
    fs.rmSync(req.file.path, { force: true })
    const sheets = doc.getPageCount()
    const job = { id: crypto.randomUUID(), name: `ID-${preset}-${countReq}x-${name}`, file: outName, pages: sheets, status: 'draft', sessionId: sid(req), idPhoto: { preset, count: countReq, perSheet, sheets }, date: new Date().toISOString() }
    db.jobs.push(job)
    save()
    res.json({ id: job.id, pages: sheets, perSheet, count: countReq })
  } catch {
    fs.rmSync(req.file.path, { force: true })
    res.status(400).json({ error: 'Could not generate ID photo sheet.' })
  }
})

app.post('/api/upload', needLicense, pin, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a file first.' })
  const name = utf(req.file.originalname), ext = path.extname(name).toLowerCase()
  if (!sniff(req.file.path, ext)) {
    fs.rmSync(req.file.path, { force: true })
    return res.status(400).json({ error: 'This file is not a valid PDF, Word document, JPG or PNG.' })
  }
  try {
    const out = await toPdf(req.file.path, ext, req.body.w, req.body.h)
    const pages = (await PDFDocument.load(fs.readFileSync(out))).getPageCount()
    const job = { id: crypto.randomUUID(), name, file: path.basename(out), pages, status: 'draft', date: new Date().toISOString() }
    db.jobs.push(job)
    save()
    res.json({ id: job.id, pages })
  } catch (e) {
    fs.rmSync(req.file.path, { force: true })
    res.status(400).json({ error: e.message === 'word' ? 'Word files need LibreOffice on the shop computer. Please upload a PDF instead.' : 'This file cannot be read.' })
  }
})

const pagesOf = (range, total) => {
  const set = new Set()
  if (!range) for (let i = 1; i <= total; i++) set.add(i)
  else for (const part of range.split(',')) { const m = part.match(/^(\d+)(?:-(\d+))?$/); for (let i = +m[1]; i <= +(m[2] || m[1]); i++) set.add(i) }
  return [...set].sort((a, b) => a - b)
}

const imposeNup = async (file, range, total, n) => {
  const src = await PDFDocument.load(fs.readFileSync(where(file)))
  const idx = pagesOf(range, total).map(p => p - 1)
  const out = await PDFDocument.create()
  const [cols, rows] = { 2: [1, 2], 4: [2, 2], 6: [2, 3], 9: [3, 3] }[n]
  const first = src.getPage(idx[0]), W = first.getWidth(), H = first.getHeight(), cw = W / cols, ch = H / rows, m = 6
  const embedded = []
  for (const i of idx) embedded.push(src.getPage(i).node.Contents() ? (await out.embedPdf(src, [i]))[0] : null)
  for (let i = 0; i < embedded.length; i += n) {
    const sheet = out.addPage([W, H])
    embedded.slice(i, i + n).forEach((pg, k) => {
      if (!pg) return
      const s = Math.min((cw - 2 * m) / pg.width, (ch - 2 * m) / pg.height), w = pg.width * s, h = pg.height * s
      sheet.drawPage(pg, { x: (k % cols) * cw + (cw - w) / 2, y: H - (Math.floor(k / cols) + 1) * ch + (ch - h) / 2, width: w, height: h })
    })
  }
  const name = crypto.randomUUID() + '.pdf'
  fs.writeFileSync(where(name), await out.save())
  return { name, sheets: out.getPageCount() }
}

const count = (range, total) => {
  if (!range) return total
  const set = new Set()
  for (const part of range.split(',')) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/)
    if (!m) return 0
    const a = +m[1], b = +(m[2] || a)
    if (a < 1 || b > total || a > b) return 0
    for (let i = a; i <= b; i++) set.add(i)
  }
  return set.size
}

const checkPrinterOnline = name => new Promise(resolve => {
  const cmd = name ? `Get-Printer -Name '${name.replace(/'/g, "''")}'` : 'Get-CimInstance Win32_Printer | Where-Object { $_.Default -eq $true }'
  execFile('powershell', ['-NoProfile', '-Command', `${cmd} | Select-Object -First 1 PrinterStatus,WorkOffline | ConvertTo-Json`], { timeout: 4000 }, (err, out) => {
    if (err || !out) return resolve({ ok: true })
    try {
      const p = JSON.parse(out)
      const offline = p.WorkOffline === true || /offline|error|paused|paperout/i.test(String(p.PrinterStatus || ''))
      resolve({ ok: !offline, reason: offline ? `Printer ${p.PrinterStatus || 'Offline'}` : '' })
    } catch { resolve({ ok: true }) }
  })
})

const print = async job => {
  try {
    const st = await checkPrinterOnline(job.device)
    if (!st.ok) {
      job.status = 'failed'
      job.statusNote = st.reason || 'Printer Offline'
      save()
      return
    }
    const options = { copies: job.copies, monochrome: !job.color, scale: 'fit' }
    if (job.paper !== 'Custom') options.paperSize = job.paper
    if (job.range) options.pages = job.range
    if (job.device) options.printer = job.device
    await printer.print(where(job.file), options)
    const after = await checkPrinterOnline(job.device)
    job.status = after.ok ? 'done' : 'failed'
    job.statusNote = after.ok ? '' : (after.reason || 'Printer Offline')
  } catch {
    job.status = 'failed'
  }
  save()
}

const run = job => {
  job.status = 'printing'
  save()
  queue = queue.then(() => print(job)).catch(console.error)
}

app.post('/api/jobs/:id', needLicense, pin, async (req, res) => {
  const sent = db.jobs.find(j => j.id === req.params.id && j.status !== 'draft')
  if (sent) return res.json({ price: sent.price })
  const job = db.jobs.find(j => j.id === req.params.id && j.status === 'draft')
  const b = req.body, profile = profiles()[b.profile]
  const range = String(b.range || '').replace(/\s/g, ''), copies = Number(b.copies)
  const selected = job && count(range, job.pages)
  if (!selected || !profile || !Number.isInteger(copies) || copies < 1 || copies > 50 || !PAPERS.includes(b.paper)) return res.status(400).json({ error: 'Check the pages and copies.' })
  const extras = services().filter(s => [].concat(b.extras).includes(s.name))
  const color = b.color === true
  const nup = [2, 4, 6, 9].includes(Number(b.nup)) ? Number(b.nup) : 1
  let sheets = selected, finalRange = range
  if (nup > 1) {
    job.status = 'processing'
    try {
      const r = await imposeNup(job.file, range, job.pages, nup)
      fs.rmSync(where(job.file), { force: true })
      job.file = r.name
      job.srcPages = job.pages
      job.pages = sheets = r.sheets
      finalRange = ''
    } catch (e) {
      console.error('N-up failed: ' + (e.stack || e))
      job.status = 'draft'
      return res.status(400).json({ error: 'Could not arrange the pages on shared sheets.' })
    }
  }
  const receipt = job.receipt || ('PS-' + new Date().getFullYear() + '-' + String(db.jobs.filter(j => j.status !== 'draft' && j.status !== 'processing').length + 1).padStart(6, '0'))
  const sp = profile.sizePrices?.[b.paper]
  const unitPrice = sp ? (color ? Number(sp.color) : Number(sp.bw)) : (color ? profile.color : profile.bw)
  Object.assign(job, { range: finalRange, copies, color, nup, paper: b.paper, type: profile.name, device: profile.device, extras: extras.map(s => s.name), price: sheets * copies * unitPrice + extras.reduce((t, s) => t + s.price, 0), status: 'pending', receipt, sessionId: sid(req), paid: false })
  save()
  if (db.settings.auto) run(job)
  res.json({ price: job.price, receipt: job.receipt, id: job.id })
})

app.post('/api/batch', needLicense, pin, async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : []
  if (!items.length || items.length > 20) return res.status(400).json({ error: 'Select between 1 and 20 files.' })
  const mine = sid(req), batchId = crypto.randomUUID()
  const receipt = 'PS-' + new Date().getFullYear() + '-' + String(db.jobs.filter(j => j.status !== 'draft' && j.status !== 'processing').length + 1).padStart(6, '0')
  const prepared = []
  for (const b of items) {
    const job = db.jobs.find(j => j.id === b.id && j.status === 'draft')
    const profile = profiles()[b.profile]
    const range = String(b.range || '').replace(/\s/g, ''), copies = Number(b.copies)
    const selected = job && count(range, job.pages)
    if (!selected || !profile || !Number.isInteger(copies) || copies < 1 || copies > 50 || !PAPERS.includes(b.paper)) {
      return res.status(400).json({ error: 'Check pages, copies, and paper size for all files.' })
    }
    const extras = services().filter(s => [].concat(b.extras).includes(s.name))
    const color = b.color === true
    const nup = [2, 4, 6, 9].includes(Number(b.nup)) ? Number(b.nup) : 1
    let sheets = selected, finalRange = range
    if (nup > 1) {
      const r = await imposeNup(job.file, range, job.pages, nup).catch(() => null)
      if (!r) return res.status(400).json({ error: 'Could not arrange pages on shared sheets.' })
      fs.rmSync(where(job.file), { force: true })
      job.file = r.name; job.srcPages = job.pages; job.pages = sheets = r.sheets; finalRange = ''
    }
    const sp = profile.sizePrices?.[b.paper]
    const unitPrice = sp ? (color ? Number(sp.color) : Number(sp.bw)) : (color ? profile.color : profile.bw)
    const price = sheets * copies * unitPrice + extras.reduce((t, s) => t + s.price, 0)
    prepared.push({ job, data: { range: finalRange, copies, color, nup, paper: b.paper, type: profile.name, device: profile.device, extras: extras.map(s => s.name), price, status: 'pending', receipt, batchId, sessionId: mine, paid: false } })
  }
  let total = 0
  for (const { job, data } of prepared) {
    Object.assign(job, data)
    total += data.price
    if (db.settings.auto) run(job)
  }
  save()
  res.json({ batchId, receipt, total, items: prepared.map(({ job }) => ({ id: job.id, name: job.name, pages: job.pages, copies: job.copies, price: job.price })) })
})

app.get('/api/batch/:id', (req, res) => {
  const mine = sid(req)
  const jobs = db.jobs.filter(j => j.batchId === req.params.id && j.status !== 'draft')
  if (!jobs.length || (jobs[0].sessionId && mine !== jobs[0].sessionId)) return res.sendStatus(404)
  const total = jobs.reduce((t, j) => t + j.price, 0)
  const sts = jobs.map(j => j.status)
  const status = sts.includes('printing') ? 'printing' : sts.includes('pending') ? 'pending' : sts.every(s => s === 'done') ? 'done' : sts.includes('failed') ? 'failed' : 'rejected'
  res.json({ batchId: req.params.id, receipt: jobs[0].receipt, total, status, items: jobs.map(j => ({ id: j.id, name: j.name, status: j.status, price: j.price })) })
})

app.get('/api/jobs/:id/preview', (req, res) => {
  const s = sid(req) || (/^[a-f0-9]{32}$/.test(String(req.query.s || '')) ? req.query.s : '')
  const job = db.jobs.find(j => j.id === req.params.id)
  if (!job || (job.sessionId && s !== job.sessionId) || !job.file || !fs.existsSync(where(job.file))) return res.sendStatus(404)
  res.type('application/pdf').sendFile(where(job.file))
})

app.get('/api/jobs/:id', (req, res) => {
  const job = db.jobs.find(j => j.id === req.params.id)
  if (!job || (job.sessionId && sid(req) !== job.sessionId)) return res.sendStatus(404)
  const active = db.jobs.filter(j => ['pending', 'printing'].includes(j.status))
  const pos = active.findIndex(j => j.id === job.id)
  res.json({ status: job.status, receipt: job.receipt, position: pos >= 0 ? pos + 1 : 0, price: job.price, name: job.name, pages: job.pages, range: job.range, copies: job.copies, paper: job.paper, type: job.type, color: job.color, extras: job.extras || [], nup: job.nup || 1, paid: !!job.paid, payRef: job.payRef || '', date: job.date })
})

app.get('/api/orders', (req, res) => {
  const mine = sid(req)
  if (!mine) return res.json([])
  const list = db.jobs.filter(j => j.sessionId === mine && j.status !== 'draft').slice(0, 30).map(j => ({
    id: j.id, receipt: j.receipt, name: j.name, date: j.date, pages: j.pages, range: j.range, copies: j.copies, color: j.color, paper: j.paper, type: j.type, price: j.price, status: j.status,
    hasFile: !!(j.file && fs.existsSync(where(j.file)))
  }))
  res.json(list)
})

app.post('/api/send', needLicense, pin, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a file first.' })
  if (BLOCKED_EXT.includes(path.extname(utf(req.file.originalname)).toLowerCase())) {
    fs.rmSync(req.file.path, { force: true })
    return res.status(400).json({ error: 'This type of file cannot be transferred.' })
  }
  db.inbox.push({ id: crypto.randomUUID(), name: utf(req.file.originalname), file: req.file.filename, date: new Date().toISOString() })
  save()
  res.json({})
})

app.get('/api/receive/:code', (req, res) => {
  if (blocked(req)) return res.status(429).send('Too many wrong tries. Wait one minute.')
  const item = db.shared.find(s => s.code === req.params.code)
  item ? res.download(where(item.file), item.name) : (miss(req), res.status(404).send('Code not found'))
})

app.get('/api/setup/status', (req, res) => res.json({ needed: !db.settings.setupDone }))

app.post('/api/setup', (req, res) => {
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip)
  if (db.settings.setupDone || req.get('cf-connecting-ip') || !local) return res.sendStatus(403)
  const { password, shop, pin } = req.body || {}
  if (!/^[\x21-\x7e]{6,}$/.test(password || '')) return res.status(400).json({ error: 'The password needs 6 or more characters with no spaces.' })
  db.settings.passwordHash = hashPw(password)
  db.settings.setupDone = true
  if (typeof shop === 'string' && shop.trim()) db.settings.shop = shop.trim().slice(0, 80)
  if (typeof pin === 'string') db.settings.pin = pin.slice(0, 40)
  save()
  res.sendStatus(204)
})

app.post('/api/jobs/:id/payment', (req, res) => {
  const mine = sid(req)
  const job = db.jobs.find(j => j.id === req.params.id && j.status !== 'draft')
  if (!job || !mine || job.sessionId !== mine) return res.sendStatus(404)
  const ref = String(req.body?.ref || '').trim().slice(0, 60)
  if (!ref) return res.status(400).json({ error: 'Enter your payment reference number.' })
  job.payRef = ref
  job.payMethod = String(req.body?.method || '').trim().slice(0, 30)
  save()
  res.sendStatus(204)
})

const admin = express.Router()
admin.use((req, res, next) => {
  if (req.get('cf-connecting-ip')) return res.sendStatus(403)
  if (blocked(req)) return res.sendStatus(429)
  if (checkPw(req.get('x-password'), db.settings.passwordHash)) return next()
  miss(req)
  res.sendStatus(401)
})

let cachedPrinters = { at: 0, list: [] }
const getPrinters = async (force = false) => {
  if (!force && Date.now() - cachedPrinters.at < 15000) return cachedPrinters.list
  try {
    const list = await printer.getPrinters().then(l => l.map(p => p.name).filter(Boolean))
    if (list.length) { cachedPrinters = { at: Date.now(), list }; return list }
  } catch {}
  return new Promise(resolve => {
    execFile('powershell', ['-NoProfile', '-Command', 'Get-Printer | Select-Object -ExpandProperty Name'], { timeout: 5000 }, (err, out) => {
      const list = (!err && out) ? out.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : []
      cachedPrinters = { at: Date.now(), list }
      resolve(list)
    })
  })
}

const qrCache = new Map()
const linkFor = async url => {
  if (!url) return null
  if (qrCache.has(url)) return qrCache.get(url)
  const item = { url, qr: await QRCode.toDataURL(url, { width: 800, margin: 4 }) }
  if (qrCache.size > 20) qrCache.clear()
  qrCache.set(url, item)
  return item
}

admin.get('/state', async (req, res) => {
  const ip = Object.values(os.networkInterfaces()).flat().find(n => n.family === 'IPv4' && !n.internal)?.address || 'localhost'
  const status = process.env.PUBLIC_URL ? 'Online' : note
  const local = await linkFor(`http://${ip}:${PORT}`)
  const open = await linkFor(process.env.PUBLIC_URL || (status === 'Online' ? tunnel : ''))
  const printers = await getPrinters()
  res.json({ local, public: open, note: status, ip, port: PORT, startup: global.getPrintstationStartup ? global.getPrintstationStartup() : false, printers, word: !!findSoffice(), cloudflared: findCloudflared() !== 'cloudflared', license: license.status(db.license), notification: license.getDueNotification(db.license, db.license.dismissed), settings: { ...publicSettings(), mode: db.settings.mode || 'auto' }, jobs: db.jobs.filter(j => j.status !== 'draft').reverse(), inbox: [...db.inbox].reverse(), shared: db.shared })
})

admin.post('/pay/:id', (req, res) => {
  const job = db.jobs.find(j => j.id === req.params.id && j.status !== 'draft')
  if (!job) return res.sendStatus(404)
  job.paid = !!req.body?.paid
  job.paidAt = job.paid ? new Date().toISOString() : ''
  save()
  res.sendStatus(204)
})

admin.get('/license', (req, res) => res.json(license.status(db.license)))

admin.post('/license', (req, res) => {
  const key = String(req.body?.key || '').trim()
  const r = license.verify(key)
  if (!r.ok) return res.status(400).json({ error: r.reason })
  db.license.key = key
  db.license.history = [{ id: crypto.randomUUID(), shop: r.payload.shop || '', plan: r.payload.plan || 'standard', activatedAt: new Date().toISOString(), expiresAt: r.payload.exp || null }, ...(db.license.history || [])].slice(0, 50)
  save()
  res.json(license.status(db.license))
})

admin.post('/license/deactivate', (req, res) => {
  db.license.key = ''
  db.license.history = [{ id: crypto.randomUUID(), plan: 'deactivated', activatedAt: new Date().toISOString(), expiresAt: null }, ...(db.license.history || [])].slice(0, 50)
  save()
  res.json(license.status(db.license))
})

admin.post('/license/dismiss', (req, res) => {
  const id = String(req.body?.id || '').slice(0, 80)
  if (id) {
    db.license.dismissed = [...new Set([...(db.license.dismissed || []), id])].slice(-100)
    save()
  }
  res.sendStatus(204)
})

admin.post('/tunnel/reconnect', (req, res) => {
  child?.kill()
  child = null
  tunnel = ''
  tunnelSync()
  res.json({ ok: true })
})

admin.post('/settings', (req, res) => {
  const b = req.body
  for (const k of ['shop', 'pin', 'profiles', 'services', 'mode']) if (typeof b[k] === 'string') db.settings[k] = b[k]
  if (typeof b.payNote === 'string') db.settings.payNote = b.payNote.slice(0, 300)
  for (const [k, max] of [['payQr', 900000], ['brandLogo', 400000]]) if (typeof b[k] === 'string' && (b[k] === '' || (b[k].startsWith('data:image/') && b[k].length < max))) db.settings[k] = b[k]
  if (typeof b.brandAccent === 'string' && (b.brandAccent === '' || /^#[0-9a-f]{6}$/i.test(b.brandAccent))) db.settings.brandAccent = b.brandAccent
  db.settings.auto = !!b.auto
  if (b.startup !== undefined && global.setPrintstationStartup) global.setPrintstationStartup(!!b.startup)
  db.settings.online = !!b.online
  if (/^[\x21-\x7e]{6,}$/.test(b.password || '')) db.settings.passwordHash = hashPw(b.password)
  save()
  tunnelSync()
  res.sendStatus(204)
})

admin.post('/jobs/:id/:action', (req, res) => {
  if (req.params.action === 'reprint') {
    const old = db.jobs.find(j => j.id === req.params.id && j.status !== 'draft')
    if (!old) return res.sendStatus(404)
    if (!old.file || !fs.existsSync(where(old.file))) return res.status(410).json({ error: 'Original file has expired or been removed.' })
    const id = crypto.randomUUID(), newFile = id + path.extname(old.file)
    fs.copyFileSync(where(old.file), where(newFile))
    const receipt = 'PS-' + new Date().getFullYear() + '-' + String(db.jobs.filter(j => j.status !== 'draft' && j.status !== 'processing').length + 1).padStart(6, '0')
    const job = { ...old, id, file: newFile, receipt, reprintOf: old.id, date: new Date().toISOString(), status: 'pending', paid: false, payRef: '', payMethod: '', paidAt: '' }
    db.jobs.unshift(job)
    save()
    if (db.settings.auto) run(job)
    return res.json({ id: job.id, receipt: job.receipt })
  }
  const job = db.jobs.find(j => j.id === req.params.id && ['pending', 'failed'].includes(j.status))
  if (!job) return res.sendStatus(404)
  if (req.params.action === 'print') run(job)
  else job.status = 'rejected'
  save()
  res.sendStatus(204)
})

admin.post('/share', upload.single('file'), (req, res) => {
  if (!req.file) return res.sendStatus(400)
  db.shared.push({ code: String(crypto.randomInt(100000, 1000000)), name: utf(req.file.originalname), file: req.file.filename })
  save()
  res.sendStatus(204)
})

admin.get('/file/:id', (req, res) => {
  const item = db.inbox.find(i => i.id === req.params.id)
  item ? res.download(where(item.file), item.name) : res.sendStatus(404)
})

admin.get('/analytics/summary', (req, res) => {
  const day = d => new Date(d).toLocaleDateString('en-CA')
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : ''
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : ''
  const jobs = db.jobs.filter(j => !['draft', 'processing'].includes(j.status) && (!from || day(j.date) >= from) && (!to || day(j.date) <= to))
  const txMap = new Map()
  for (const j of jobs) {
    const key = j.batchId || j.id
    if (!txMap.has(key)) txMap.set(key, { id: key, items: [], price: 0, paid: true, status: j.status, isBatch: !!j.batchId })
    const tx = txMap.get(key)
    tx.items.push(j)
    tx.price += Number(j.price || 0)
    if (!j.paid) tx.paid = false
  }
  const txs = [...txMap.values()]
  const paidTxs = txs.filter(t => t.paid)
  const paidRevenue = paidTxs.reduce((s, t) => s + t.price, 0)
  const completedRevenue = jobs.filter(j => j.status === 'done').reduce((s, j) => s + Number(j.price || 0), 0)
  const totalSheets = jobs.filter(j => j.status === 'done').reduce((s, j) => s + Number(j.pages || 0) * Number(j.copies || 1), 0)
  const paperSizes = {}
  for (const j of jobs) paperSizes[j.paper || 'A4'] = (paperSizes[j.paper || 'A4'] || 0) + 1
  const categories = { regular: 0, idPhoto: 0, passport: 0, batch: 0 }
  for (const t of txs) {
    if (t.isBatch) categories.batch++
    else if (t.items[0]?.idPhoto?.preset === 'passport') categories.passport++
    else if (t.items[0]?.idPhoto) categories.idPhoto++
    else categories.regular++
  }
  res.json({
    totalTransactions: txs.length,
    paidTransactions: paidTxs.length,
    paidRevenue,
    completedRevenue,
    avgTransactionValue: txs.length ? Math.round(completedRevenue / txs.length) : 0,
    completedOrders: txs.filter(t => t.items.every(i => i.status === 'done')).length,
    pendingOrders: txs.filter(t => t.items.some(i => ['pending', 'printing'].includes(i.status))).length,
    totalSheets,
    paperSizes,
    categories
  })
})

admin.get('/report', async (req, res) => {
  const day = d => new Date(d).toLocaleDateString('en-CA')
  const safe = v => /^[=+\-@]/.test(v) ? "'" + v : String(v ?? '')
  const table = [['Receipt', 'Date', 'File', 'Paper', 'Type', 'Copies', 'Price', 'Status', 'Payment', 'Reference'], ...db.jobs
    .filter(j => j.status !== 'draft' && (!req.query.from || day(j.date) >= req.query.from) && (!req.query.to || day(j.date) <= req.query.to))
    .map(j => [j.receipt || '', new Date(j.date).toLocaleString(), safe(j.name), j.paper, j.type, j.copies, j.price, j.status, j.paid ? 'Paid' : j.payRef ? 'Reference submitted' : 'Unpaid', safe(j.payRef || '')])]
  if (req.query.type === 'csv') return res.attachment('sales.csv').send('\ufeff' + table.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join()).join('\r\n'))
  const data = table.map(r => r.map(v => ({ value: v ?? '', type: typeof v === 'number' ? Number : String })))
  res.attachment('sales.xlsx').send(await writeXlsx(data).toBuffer())
})

admin.get('/diagnostics', async (req, res) => {
  const pkg = require('./package.json')
  res.json({
    version: pkg.version,
    node: process.version,
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    uptimeSeconds: Math.round(process.uptime()),
    printers: await getPrinters(),
    tunnel: process.env.PUBLIC_URL ? 'Online' : note,
    license: license.status(db.license).state
  })
})

admin.get('/logs', (req, res) => {
  if (!fs.existsSync(LOG)) return res.attachment('printstation.log').send('')
  const text = fs.readFileSync(LOG, 'utf8').replace(/(password|x-password|x-pin|key)[=:]\s*\S+/gi, '$1=[REDACTED]')
  res.attachment('printstation.log').send(text)
})

const backupSha = payload => crypto.createHash('sha256').update(JSON.stringify({ settings: payload.settings, jobs: payload.jobs, inbox: payload.inbox, shared: payload.shared })).digest('hex')
const makeBackup = () => {
  const { passwordHash, setupDone, ...s } = db.settings
  const payload = { version: 2, settings: s, jobs: db.jobs, inbox: db.inbox, shared: db.shared }
  return { ...payload, checksum: backupSha(payload) }
}

admin.get('/backup', (req, res) => res.attachment('backup.json').send(JSON.stringify(makeBackup())))

admin.post('/restore', (req, res) => {
  const { settings, jobs, inbox, shared, checksum } = req.body
  if (!settings || typeof settings.profiles !== 'string' || typeof settings.services !== 'string' || ![jobs, inbox, shared].every(Array.isArray)) return res.sendStatus(400)
  if (checksum && checksum !== backupSha({ settings, jobs, inbox, shared })) return res.status(400).json({ error: 'Backup checksum mismatch.' })
  try {
    const dir = path.join(DATA_DIR, 'backups'), tmp = path.join(dir, 'pre-restore-' + Date.now() + '.json.tmp'), dest = tmp.slice(0, -4)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(makeBackup()))
    fs.renameSync(tmp, dest)
  } catch {}
  const { password, passwordHash, setupDone, ...safeSettings } = settings
  Object.assign(db, { settings: { ...db.settings, ...safeSettings }, jobs, inbox, shared })
  save()
  res.sendStatus(204)
})

admin.post('/clear', (req, res) => {
  for (const f of fs.readdirSync(FILES)) fs.rmSync(where(f), { force: true })
  db.jobs = []
  db.inbox = []
  db.shared = []
  save()
  res.sendStatus(204)
})

const storageStats = () => {
  const files = fs.existsSync(FILES) ? fs.readdirSync(FILES) : []
  const totalBytes = files.reduce((t, f) => { try { return t + fs.statSync(where(f)).size } catch { return t } }, 0)
  return { totalFiles: files.length, totalBytes, retentionDays: Number(db.settings.retentionDays ?? 7), logs: db.cleanupLogs || [] }
}

const runCleanup = () => {
  const days = Number(db.settings.retentionDays ?? 7)
  if (!days || days <= 0) return { removedFiles: 0, freedBytes: 0 }
  const cutoff = Date.now() - days * 86400000
  let removedFiles = 0, freedBytes = 0
  for (const j of db.jobs) {
    if (['done', 'failed', 'rejected'].includes(j.status) && j.file && new Date(j.date).getTime() < cutoff) {
      const p = where(j.file)
      if (fs.existsSync(p)) { try { freedBytes += fs.statSync(p).size; fs.unlinkSync(p); removedFiles++ } catch {} }
      j.file = ''
    }
  }
  db.inbox = db.inbox.filter(i => {
    if (new Date(i.date).getTime() < cutoff) {
      const p = where(i.file)
      if (fs.existsSync(p)) { try { freedBytes += fs.statSync(p).size; fs.unlinkSync(p); removedFiles++ } catch {} }
      return false
    }
    return true
  })
  db.cleanupLogs = [{ date: new Date().toISOString(), removedFiles, freedBytes }, ...(db.cleanupLogs || [])].slice(0, 20)
  save()
  return { removedFiles, freedBytes }
}

admin.get('/storage', (req, res) => res.json(storageStats()))
admin.post('/cleanup', (req, res) => {
  if (req.body?.retentionDays !== undefined) { db.settings.retentionDays = Number(req.body.retentionDays); save() }
  const result = runCleanup()
  res.json({ ...result, ...storageStats() })
})
setInterval(runCleanup, 6 * 3600000)

const backupNow = () => {
  try {
    const dir = path.join(DATA_DIR, 'backups'), file = path.join(dir, 'db-' + new Date().toLocaleDateString('en-CA') + '.json')
    fs.mkdirSync(dir, { recursive: true })
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file + '.tmp', JSON.stringify(makeBackup()))
      fs.renameSync(file + '.tmp', file)
    }
    for (const f of fs.readdirSync(dir).filter(f => /^db-.*[.]json$/.test(f)).sort().slice(0, -14)) fs.rmSync(path.join(dir, f), { force: true })
  } catch (e) { console.error('Automatic backup failed: ' + e.message) }
}
backupNow()
setInterval(backupNow, 6 * 3600000)
setInterval(() => { if (license.status(db.license).state !== 'expired') { db.license.lastSeen = new Date().toISOString(); save() } }, 3600000)

app.post('/api/reprint/:id', needLicense, pin, (req, res) => {
  const mine = sid(req)
  const old = mine && db.jobs.find(j => j.id === req.params.id && j.sessionId === mine)
  if (!old) return res.status(404).json({ error: 'Order not found.' })
  if (!old.file || !fs.existsSync(where(old.file))) return res.status(410).json({ error: 'Original file has expired or been removed.' })
  const id = crypto.randomUUID()
  const ext = path.extname(old.file)
  const newFile = id + ext
  fs.copyFileSync(where(old.file), where(newFile))
  const receipt = 'PS-' + new Date().getFullYear() + '-' + String(db.jobs.filter(j => j.status !== 'draft').length + 1).padStart(6, '0')
  const job = { ...old, id, file: newFile, receipt, date: new Date().toISOString(), status: 'pending', paid: false, payRef: '', payMethod: '', paidAt: '' }
  db.jobs.unshift(job)
  save()
  if (db.settings.auto) run(job)
  res.json({ id: job.id, receipt: job.receipt, price: job.price })
})

app.use('/api/admin', admin)
app.use((err, req, res, next) => {
  console.error(err.message)
  res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 500).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The file is larger than 25 MB.' : 'The shop computer had a problem. Try again.' })
})
app.listen(PORT, '0.0.0.0', () => {
  console.log(`PrintStation is running. Admin page: http://localhost:${PORT}/admin.html`)
  tunnelSync()
}).on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use.` : e.message); process.exit(1) })
