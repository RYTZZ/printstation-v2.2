const { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog } = require('electron')
const path = require('path')
const http = require('http')

const PORT = process.env.PORT || 3000
let mainWindow = null
let kioskWindow = null
let tray = null
let isQuitting = false
let browserOpened = false

if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
})

function startBackend() {

  process.env.PRINTSTATION_DATA_DIR = path.join(app.getPath('userData'), 'data')
  process.env.PORT = String(PORT)
  global.getPrintstationStartup = () => app.getLoginItemSettings().openAtLogin
  global.setPrintstationStartup = enabled => {
    app.setLoginItemSettings({ openAtLogin: !!enabled, args: ['--hidden'] })
    return app.getLoginItemSettings().openAtLogin
  }
  require('./server.js')
}

function createMainWindow() {
  const iconPath = path.join(__dirname, 'assets', 'printstation-compact-dark-2048.png')
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 640,
    title: 'PrintStation Admin',
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  })

  mainWindow.loadURL(`http://127.0.0.1:${PORT}/admin.html`)

  mainWindow.on('close', e => {
    if (!isQuitting) {
      e.preventDefault()
      mainWindow.hide()
      tray?.displayBalloon?.({
        title: 'PrintStation is still running',
        content: 'The local print server remains active in the system tray.'
      })
    }
  })
}

function openKioskWindow() {
  if (kioskWindow && !kioskWindow.isDestroyed()) {
    kioskWindow.show()
    kioskWindow.focus()
    return
  }
  kioskWindow = new BrowserWindow({
    fullscreen: true,
    title: 'PrintStation Customer Kiosk',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  })
  kioskWindow.loadURL(`http://127.0.0.1:${PORT}/?kiosk=1`)

  kioskWindow.webContents.on('will-navigate', (e, url) => {
    try { if (new URL(url).pathname.startsWith('/admin')) e.preventDefault() } catch { e.preventDefault() }
  })
  kioskWindow.on('closed', () => { kioskWindow = null })
}

function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      const req = http.get(url, res => {
        res.resume()
        if (res.statusCode === 200) return resolve()
        retry()
      })
      req.on('error', retry)
      req.setTimeout(1000, () => { req.destroy(); retry() })
    }
    const retry = () => {
      if (Date.now() - start >= timeoutMs) return reject(new Error('PrintStation server did not respond in time.'))
      setTimeout(check, 250)
    }
    check()
  })
}

function openDefaultBrowser(force = false) {
  if (browserOpened && !force) return
  browserOpened = true
  shell.openExternal(`http://localhost:${PORT}/`)
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'printstation-compact-dark-2048.png')).resize({ width: 16, height: 16 })
  tray = new Tray(icon)
  tray.setToolTip('PrintStation v2.2 — Server Running')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open in Default Browser', click: () => openDefaultBrowser(true) },
    { label: 'Open Admin Dashboard', click: () => { mainWindow?.show(); mainWindow?.focus() } },
    { label: 'Open Customer Kiosk Mode', click: openKioskWindow },
    { type: 'separator' },
    { label: 'Quit PrintStation', click: () => { isQuitting = true; app.quit() } }
  ]))
  tray.on('double-click', () => { mainWindow?.show(); mainWindow?.focus() })
}

app.whenReady().then(async () => {
  startBackend()
  const startHidden = process.argv.includes('--hidden')
  try {
    await waitForServer(`http://127.0.0.1:${PORT}/api/health`)
    createMainWindow()
    if (startHidden) mainWindow.hide()
    else openDefaultBrowser()
    createTray()
  } catch (err) {
    dialog.showErrorBox('PrintStation Startup Error', err.message || 'Failed to start the PrintStation server.')
    app.quit()
  }
})

app.on('before-quit', () => { isQuitting = true })
