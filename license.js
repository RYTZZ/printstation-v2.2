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

const getDueNotification = (lic, dismissed = []) => {
  const st = status(lic)
  const done = new Set(dismissed)
  const pick = (id, title, msg, level, cta) => done.has(id) ? null : { id, title, msg, level, cta, state: st.state, daysLeft: st.daysLeft, expires: st.expires || null, plan: st.plan || 'Free Trial' }
  if (st.state === 'trial') {
    const day = TRIAL_DAYS - st.daysLeft + 1
    const base = 'trial-' + (lic.trialStart || '').slice(0, 10)
    if (day >= 14) return pick(`${base}-d14`, 'Final Trial Day', 'This is your final day of the PrintStation free trial. Subscribe today to avoid service interruption.', 'warn', 'Subscribe Now')
    if (day === 13) return pick(`${base}-d13`, '1 Day Remaining', 'Your PrintStation free trial expires tomorrow. Choose your subscription to keep your printing operations running.', 'warn', 'Subscribe Now')
    if (day >= 11) return pick(`${base}-d11`, '3 Days Remaining', 'Your PrintStation free trial will expire in 3 days. Subscribe to continue using the full system without interruption.', 'warn', 'View Subscription')
    if (day >= 7) return pick(`${base}-d7`, 'Your Trial Is in Progress', "You're halfway through your 14-day PrintStation trial. Explore the features and make the most of your remaining trial period.", 'info', 'Continue Exploring')
  } else if (st.state === 'expired') {
    const base = 'exp-' + (lic.trialStart || '').slice(0, 10)
    return pick(base, 'Trial Expired', 'Your 14-day free trial has ended. Subscribe to PrintStation to restore access to the full system.', 'danger', 'View Subscription Options')
  } else if (st.state === 'licensed' && st.expires) {
    const left = Math.ceil((new Date(st.expires).getTime() - Date.now()) / 86400000)
    const base = 'paid-' + st.expires.slice(0, 10)
    if (left <= 0) return pick(`${base}-0`, 'Subscription Expired', 'Your PrintStation subscription has expired. Renew to continue uninterrupted service.', 'danger', 'Renew Subscription')
    if (left === 1) return pick(`${base}-1`, 'Subscription Expires Tomorrow', 'Your PrintStation subscription expires tomorrow. Renew now to avoid interruption.', 'warn', 'Renew Subscription')
    if (left <= 3) return pick(`${base}-3`, '3 Days Remaining', 'Your PrintStation subscription expires in 3 days.', 'warn', 'Renew Subscription')
    if (left <= 7) return pick(`${base}-7`, '7 Days Remaining', 'Your PrintStation subscription expires in 7 days.', 'warn', 'Renew Subscription')
    if (left <= 14) return pick(`${base}-14`, '14 Days Remaining', 'Your PrintStation subscription expires in 14 days.', 'info', 'Renew Subscription')
    if (left <= 30) return pick(`${base}-30`, 'Your Subscription Is Almost Ending', 'Your PrintStation subscription expires within 30 days.', 'info', 'Renew Subscription')
  }
  return null
}

module.exports = { verify, status, getDueNotification, machineId, b64, TRIAL_DAYS }
