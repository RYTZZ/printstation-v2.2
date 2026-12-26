const crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path')

const TRIAL_DAYS = 14
const b64 = b => Buffer.from(b).toString('base64url')

const machineId = () => {
  const macs = Object.values(os.networkInterfaces()).flat().filter(n => !n.internal && n.mac && n.mac !== '00:00:00:00:00:00').map(n => n.mac).sort()
  return crypto.createHash('sha256').update(os.hostname() + '|' + (macs[0] || '')).digest('hex').slice(0, 16).toUpperCase()
}

const publicKey = () => {
  try { return crypto.createPublicKey(fs.readFileSync(path.join(__dirname, 'license-public.pem'))) } catch { return null }
}

const verify = key => {
  const pub = publicKey()
  if (!pub) return { ok: false, reason: 'License verification key is missing from this installation.' }
  const [body, sig] = String(key || '').trim().split('.')
  if (!body || !sig) return { ok: false, reason: 'That license key is not valid.' }
  let valid = false
  try { valid = crypto.verify(null, Buffer.from(body), pub, Buffer.from(sig, 'base64url')) } catch {}
  if (!valid) return { ok: false, reason: 'That license key is not valid.' }
  let payload
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { return { ok: false, reason: 'That license key is not valid.' } }
  if (payload.machine && payload.machine !== machineId()) return { ok: false, reason: 'This license key was issued for a different computer.' }
  if (payload.exp && Date.now() > new Date(payload.exp).getTime()) return { ok: false, reason: 'This license key has expired.' }
  return { ok: true, payload }
}

const status = lic => {
  const machine = machineId()
  let reason = ''
  if (lic.key) {
    const r = verify(lic.key)
    if (r.ok) return { state: 'licensed', plan: r.payload.plan || 'standard', shop: r.payload.shop || '', expires: r.payload.exp || null, machine }
    reason = r.reason
  }
  const tampered = lic.lastSeen && Date.now() < new Date(lic.lastSeen).getTime() - 86400000
  const left = Math.ceil((new Date(lic.trialStart).getTime() + TRIAL_DAYS * 86400000 - Date.now()) / 86400000)
  if (!tampered && left > 0) return { state: 'trial', daysLeft: left, machine, reason }
  return { state: 'expired', machine, reason: reason || (tampered ? 'The system clock appears to have been set back.' : 'The free trial has ended.') }
}

module.exports = { verify, status, machineId, b64, TRIAL_DAYS }
