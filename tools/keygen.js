const crypto = require('crypto'), fs = require('fs'), path = require('path')

const privatePath = path.join(__dirname, 'private.pem')
const publicPath = path.join(__dirname, '..', 'license-public.pem')
const args = process.argv.slice(2)
const flag = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }

if (args[0] === 'init') {
  if (fs.existsSync(privatePath)) {
    console.error('private.pem already exists. Refusing to overwrite it, because existing licenses would stop working.')
    process.exit(1)
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  fs.writeFileSync(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  fs.writeFileSync(publicPath, publicKey.export({ type: 'spki', format: 'pem' }))
  console.log('Created tools/private.pem (KEEP SECRET AND BACK IT UP) and license-public.pem (ships with the app).')
} else if (args[0] === 'issue') {
  const shop = flag('shop')
  if (!shop) { console.error('Usage: node tools/keygen.js issue --shop "Shop Name" [--machine ID] [--days 365] [--plan standard]'); process.exit(1) }
  const days = Number(flag('days') || 0)
  const payload = { shop, plan: flag('plan') || 'standard', issued: new Date().toISOString() }
  if (flag('machine')) payload.machine = flag('machine').toUpperCase()
  if (days > 0) payload.exp = new Date(Date.now() + days * 86400000).toISOString()
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = crypto.sign(null, Buffer.from(body), crypto.createPrivateKey(fs.readFileSync(privatePath))).toString('base64url')
  console.log(body + '.' + sig)
} else {
  console.log('Commands:\n  node tools/keygen.js init\n  node tools/keygen.js issue --shop "Shop Name" [--machine ID] [--days 365] [--plan standard]')
}
