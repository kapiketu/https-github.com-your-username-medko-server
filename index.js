console.log("⚡️ [DEBUG] index.js script loaded.");
require('dotenv').config();
console.log("⚡️ [DEBUG] dotenv loaded.");
const express = require('express');
console.log("⚡️ [DEBUG] express loaded.");
const Razorpay = require('razorpay');
console.log("⚡️ [DEBUG] Razorpay loaded.");
const cors = require('cors');
console.log("⚡️ [DEBUG] cors loaded.");
const path = require('path');
const fs = require('fs');
let admin = null;
try {
  admin = require('firebase-admin');
} catch (e) {
  console.warn("⚠️ firebase-admin module not found yet. Push notifications will run in fallback mode.");
}

let serviceAccount = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    } catch (e) {
      const decoded = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT, 'base64').toString('utf8');
      serviceAccount = JSON.parse(decoded);
    }
    console.log("⚡️ [DEBUG] service-account loaded from FIREBASE_SERVICE_ACCOUNT env variable.");
  } else if (fs.existsSync('/etc/secrets/service-account.json')) {
    serviceAccount = JSON.parse(fs.readFileSync('/etc/secrets/service-account.json', 'utf8'));
    console.log("⚡️ [DEBUG] service-account loaded from /etc/secrets/service-account.json.");
  } else if (fs.existsSync(path.join(__dirname, 'service-account.json'))) {
    serviceAccount = require('./service-account.json');
    console.log("⚡️ [DEBUG] service-account loaded from local service-account.json file.");
  } else {
    console.warn("⚠️ Warning: service-account.json not found and FIREBASE_SERVICE_ACCOUNT not set in env.");
  }
} catch (err) {
  console.warn("⚠️ Warning: Could not initialize serviceAccount:", err.message);
}

let adminApp = null;
try {
  if (admin && serviceAccount) {
    adminApp = admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
    console.log("⚡️ [DEBUG] Firebase Admin SDK initialized for Push Notifications.");
  } else {
    console.warn("⚠️ Firebase Admin SDK not initialized: " + (!admin ? "firebase-admin module missing" : "serviceAccount missing"));
  }
} catch (e) {
  console.warn("⚠️ Firebase Admin SDK init note:", e.message);
}

const app = express();
app.set('trust proxy', 1); // Render puts one proxy in front of the app; makes req.ip the real caller
app.use(cors());
app.use(express.json());
console.log("⚡️ [DEBUG] Express app setup completed.");

// Health check endpoint for Cloud platforms (Render, Cloud Run, etc.)
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'medko-production-server', timestamp: new Date().toISOString() });
});
app.get('/health', (req, res) => {
  res.json({ status: 'healthy' });
});

// ===== IDENTITY & ACCESS CONTROL =====
// Login tokens carry { phone, doctorId, patientIds }. These claims are set only by this server,
// after the SMS code is verified. firestore.rules relies on the same claims.

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Does a stored record belong to this verified number (digits including country code)?
function recordMatchesPhone(record, cleanPhone) {
  const raw = String(record.phone || '');
  const digits = raw.replace(/\D/g, '');
  const country = String(record.countryCode || '').replace(/\D/g, '');
  if (!digits) return false;
  if (country) return (country + digits) === cleanPhone || (digits === cleanPhone && digits.startsWith(country));
  // Older records without a country code were saved as 10-digit Indian numbers
  if (!raw.trim().startsWith('+') && digits.length === 10) return ('91' + digits) === cleanPhone;
  return digits === cleanPhone;
}

async function findRecordsByPhone(collection, cleanPhone) {
  const formats = [];
  for (let i = 0; i <= 3; i++) {
    const part = cleanPhone.slice(i);
    if (part.length >= 7) formats.push(part, '+' + part);
  }
  const snap = await admin.firestore().collection(collection).where('phone', 'in', formats).get();
  return snap.docs
    .filter(d => recordMatchesPhone(d.data(), cleanPhone))
    .sort((a, b) => a.createTime.toMillis() - b.createTime.toMillis());
}

// Find the doctor / patient records owned by a verified phone number
async function resolveIdentity(cleanPhone) {
  const uid = 'doc_' + cleanPhone;
  const [ownDoc, doctorDocs, patientDocs] = await Promise.all([
    admin.firestore().collection('doctors').doc(uid).get(),
    findRecordsByPhone('doctors', cleanPhone),
    findRecordsByPhone('patients', cleanPhone)
  ]);
  // Prefer the record created by this number, then older records, over another
  // doctor's record that merely lists this number
  const doctor = ownDoc.exists ? ownDoc : (doctorDocs.find(d => !d.id.startsWith('doc_')) || doctorDocs[0]);
  return {
    phone: cleanPhone,
    doctorId: doctor ? doctor.id : null,
    patientIds: patientDocs.slice(0, 20).map(d => d.id) // Firebase limits claims to 1000 bytes
  };
}

function identityClaims(identity) {
  const claims = { phone: identity.phone, patientIds: identity.patientIds };
  if (identity.doctorId) claims.doctorId = identity.doctorId;
  return claims;
}

// Work out who sent a request from its Firebase login token
async function readIdentity(req) {
  if (!adminApp) throw httpError(503, "Authentication service unavailable");
  const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!match) throw httpError(401, "Please sign in to continue");

  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(match[1]);
  } catch (e) {
    throw httpError(401, "Session expired. Please sign in again.");
  }

  try {
    const uidPhone = /^doc_(\d{7,15})$/.exec(decoded.uid);
    const phone = decoded.phone || (uidPhone && uidPhone[1]) || String(decoded.phone_number || '').replace(/\D/g, '');
    const doctorIds = new Set([decoded.uid]);
    const patientIds = new Set([decoded.uid]);
    const addIds = (d, p) => { if (d) doctorIds.add(d); (p || []).forEach(id => patientIds.add(id)); };
    addIds(decoded.doctorId, decoded.patientIds);
    if (!Array.isArray(decoded.patientIds) && phone) {
      // Session created before claims were introduced
      const identity = await resolveIdentity(phone);
      addIds(identity.doctorId, identity.patientIds);
    }
    return { uid: decoded.uid, phone, doctorIds, patientIds };
  } catch (e) {
    console.error("Identity lookup failed:", e.message);
    throw httpError(503, "Could not check your account. Please try again.");
  }
}

// Reject requests without a valid Firebase login token
async function requireAuth(req, res, next) {
  try {
    req.identity = await readIdentity(req);
  } catch (error) {
    return sendRouteError(res, "Sign-in check", error);
  }
  next();
}

function requireOwnDoctorId(req, res, next) {
  const { doctorId } = req.body;
  if (!doctorId) return res.status(400).json({ error: "Missing doctorId" });
  if (typeof doctorId !== 'string' || !/^[\w-]+$/.test(doctorId) || !req.identity.doctorIds.has(doctorId)) {
    return res.status(403).json({ error: "You can only manage your own account" });
  }
  next();
}

// Fixed-window limiter for a caller (signed-in user, otherwise IP address)
function limitRequests(name, max, windowMs) {
  return (req, res, next) => {
    const who = req.identity ? req.identity.uid : req.ip;
    if (!checkOtpRateLimit(`${name}_${who}`, max, windowMs)) {
      return res.status(429).json({ error: "Too many requests. Please wait and try again." });
    }
    next();
  };
}

// ===== BOOKING =====
const SAFE_ID = /^[\w-]{1,128}$/;

function readSlotRequest(body) {
  const { doctorId, date } = body || {};
  if (typeof doctorId !== 'string' || !SAFE_ID.test(doctorId)) throw httpError(400, "Invalid doctor");
  if (typeof date !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(date)) throw httpError(400, "Invalid date");
  return { doctorId, date };
}

function dayAppointments(doctorId, date) {
  return admin.firestore().collection('appointments').where('doctorId', '==', doctorId).where('date', '==', date);
}

// Times already taken with a doctor. Never returns who booked them.
app.post('/api/booked-times', requireAuth, limitRequests('booked-times', 120, 60000), async (req, res) => {
  try {
    const { doctorId, date } = readSlotRequest(req.body);
    const snap = await dayAppointments(doctorId, date).get();
    const times = snap.docs.map(d => d.data()).filter(a => a.status !== 'cancelled' && a.time).map(a => a.time);
    res.json({ times: [...new Set(times)] });
  } catch (error) {
    sendRouteError(res, "Booked times", error);
  }
});

// Book an appointment, or move one (reschedule: true). The check and the save happen in one
// transaction, so two people can never get the same time.
app.post('/api/book-appointment', requireAuth, limitRequests('book', 30, 60000), async (req, res) => {
  try {
    const { doctorId, date } = readSlotRequest(req.body);
    const { appointmentId, patientId, time, reschedule } = req.body;
    if (typeof patientId !== 'string' || !SAFE_ID.test(patientId)) throw httpError(400, "Invalid patient");
    if (typeof appointmentId !== 'string' || !SAFE_ID.test(appointmentId)) throw httpError(400, "Invalid appointment");
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw httpError(400, "Invalid time");
    // One day of tolerance, because the clinic can be behind the server's time zone
    if (date < new Date(Date.now() - 86400000).toISOString().slice(0, 10)) throw httpError(400, "Please choose a future date");

    const isPatient = req.identity.patientIds.has(patientId);
    const isDoctor = req.identity.doctorIds.has(doctorId);
    if (!isPatient && !isDoctor) throw httpError(403, "You can only book your own appointments");

    const store = admin.firestore();
    const apptRef = store.collection('appointments').doc(appointmentId);
    const patientRef = store.collection('patients').doc(patientId);
    // Bookings for the same doctor and day wait for each other on this document
    const lockRef = store.collection('booking_locks').doc(`${doctorId}_${date}`);

    const savedId = await store.runTransaction(async (tx) => {
      const [, doctorSnap, patientSnap, apptSnap, daySnap] = await Promise.all([
        tx.get(lockRef),
        tx.get(store.collection('doctors').doc(doctorId)),
        tx.get(patientRef),
        tx.get(apptRef),
        tx.get(dayAppointments(doctorId, date))
      ]);
      if (!doctorSnap.exists) throw httpError(404, "Doctor not found");
      if (!patientSnap.exists) throw httpError(404, "Patient not found");
      const linkedDoctors = patientSnap.data().doctorIds || [];
      if (!isPatient && !linkedDoctors.includes(doctorId)) throw httpError(403, "This patient is not registered with your clinic");

      const existing = apptSnap.exists ? apptSnap.data() : null;
      if (existing && (existing.doctorId !== doctorId || existing.patientId !== patientId)) {
        throw httpError(403, "You can only change your own appointments");
      }
      if (reschedule) {
        if (!existing) throw httpError(404, "Appointment not found");
        if (existing.status !== 'waiting') throw httpError(400, "This appointment can no longer be moved");
      } else if (existing) {
        return appointmentId; // The same request was already saved (retry after a slow connection)
      }

      const taken = daySnap.docs.find(d => d.id !== appointmentId && d.data().time === time && d.data().status !== 'cancelled');
      // The patient already has this time, e.g. they tapped again after losing the connection
      if (taken && !reschedule && taken.data().patientId === patientId) return taken.id;
      if (taken) throw httpError(409, "This time slot is already booked. Please choose another time.");

      tx.set(lockRef, { updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      if (reschedule) {
        tx.update(apptRef, { date, time });
      } else {
        tx.set(apptRef, { doctorId, patientId, date, time, status: 'waiting', notes: '' });
      }
      if (!linkedDoctors.includes(doctorId)) {
        tx.update(patientRef, { doctorIds: admin.firestore.FieldValue.arrayUnion(doctorId) });
      }
      return appointmentId;
    });
    res.json({ success: true, id: savedId });
  } catch (error) {
    sendRouteError(res, "Booking", error);
  }
});

// ===== ACCOUNT DELETION =====
// Done here because the app is not allowed to delete prescriptions or stop ads by itself.
// Every step can be repeated, so if one fails the person can simply try again.

// "prescriptions/x_1.pdf" from a Firebase download link, otherwise null
function storedFilePath(url) {
  const match = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/([^?#]+)/.exec(String(url || ''));
  try {
    return match ? decodeURIComponent(match[1]) : null;
  } catch (e) {
    return null;
  }
}

// Uploaded files are removed as well as possible: a storage problem is logged, but it
// must not stop someone from deleting their account.
async function deleteStoredFiles(owner, prefixes, paths = []) {
  try {
    const bucket = admin.storage().bucket(process.env.FIREBASE_STORAGE_BUCKET || `${serviceAccount.project_id}.firebasestorage.app`);
    const jobs = [
      ...prefixes.map(prefix => bucket.deleteFiles({ prefix, force: true })),
      ...paths.map(path => bucket.file(path).delete({ ignoreNotFound: true }))
    ];
    const work = Promise.allSettled(jobs).then(results => {
      const failed = results.filter(r => r.status === 'rejected');
      if (failed.length) console.error(`Account deletion: files left for ${owner}:`, String(failed[0].reason?.message || failed[0].reason));
    });
    let timer;
    await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, 15000); })]);
    clearTimeout(timer);
  } catch (e) {
    console.error(`Account deletion: files left for ${owner}:`, e.message);
  }
}

async function deletePatientRecords(patientId) {
  const store = admin.firestore();
  const files = new Set();
  for (const name of ['appointments', 'prescriptions', 'reports']) {
    const { docs } = await store.collection(name).where('patientId', '==', patientId).get();
    for (const doc of docs) {
      const { file, fileUrl, doctorId } = doc.data();
      // Patients can edit their reports, so a link in one is not proof that the file is theirs.
      // Their report files are found by folder instead.
      const path = name === 'reports' ? null : storedFilePath(file || fileUrl);
      if (path && path.startsWith(`prescriptions/${doctorId}_`)) files.add(path);
    }
    for (let i = 0; i < docs.length; i += 200) {
      const batch = store.batch();
      docs.slice(i, i + 200).forEach(doc => {
        batch.delete(doc.ref);
        if (name === 'appointments') batch.delete(store.collection('payments').doc(doc.id));
      });
      await batch.commit();
    }
  }
  return [...files];
}

async function deletePatientAccount(patientId) {
  const files = await deletePatientRecords(patientId);
  await admin.firestore().collection('patients').doc(patientId).delete();
  // Anything booked while the lines above were running
  files.push(...await deletePatientRecords(patientId));
  await deleteStoredFiles(patientId, [`reports/${patientId}/`, `reports/${patientId}_`], files);
}

// Visits and prescriptions stay: they belong to the patients too
async function deleteDoctorAccount(doctorId) {
  const store = admin.firestore();
  const customer = getCustomer();
  try {
    if (customer) {
      await stopCampaign(customer, doctorId);
    } else if ((await store.collection('ad_accounts').doc(doctorId).get()).data()?.running) {
      throw new Error("Google Ads is not connected");
    }
  } catch (e) {
    // Without the account nobody could stop the ads any more
    console.error(`Account deletion: could not stop ads for ${doctorId}:`, e.message);
    throw httpError(502, "We could not stop your ads, so your account was not deleted. Please try again in a few minutes.");
  }
  const { docs: payments } = await store.collection('payments').where('doctorId', '==', doctorId).get();
  for (let i = 0; i < payments.length; i += 400) {
    const batch = store.batch();
    payments.slice(i, i + 400).forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
  await store.collection('doctor_private').doc(doctorId).delete();
  await deleteDoctorActivity(doctorId);
  await store.collection('doctors').doc(doctorId).delete();
  await deleteStoredFiles(doctorId, [`signatures/${doctorId}_`]);
}

app.post('/api/delete-account', requireAuth, limitRequests('delete-account', 10, 60000), async (req, res) => {
  try {
    const { role, id } = req.body || {};
    if (role !== 'doctor' && role !== 'patient') throw httpError(400, "Invalid account type");
    const ownIds = role === 'doctor' ? req.identity.doctorIds : req.identity.patientIds;
    if (typeof id !== 'string' || !SAFE_ID.test(id) || !ownIds.has(id)) throw httpError(403, "You can only delete your own account");
    await (role === 'doctor' ? deleteDoctorAccount(id) : deletePatientAccount(id));
    res.json({ success: true });
  } catch (error) {
    sendRouteError(res, "Account deletion", error);
  }
});

// ===== QR CHECK-IN =====
// Used in the waiting room by people who are not logged in, so these routes never reveal
// whether a phone number is already known.

async function loadCheckinClinic(doctorId) {
  if (!adminApp) throw httpError(503, "Check-in is unavailable right now. Please tell the reception.");
  if (typeof doctorId !== 'string' || !SAFE_ID.test(doctorId)) throw httpError(400, "Invalid clinic code");
  const snap = await admin.firestore().collection('doctors').doc(doctorId).get();
  if (!snap.exists) throw httpError(404, "Clinic not found. Please ask the reception for a new QR code.");
  return snap;
}

function publicClinicDetails(snap) {
  const { name, clinicName, countryCode } = snap.data();
  return { name: name || '', clinicName: clinicName || '', countryCode: String(countryCode || '').replace(/\D/g, '') };
}

// Same rule as samePersonName() in the app
function samePersonName(a, b) {
  const words = value => String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/\s+/).filter(Boolean);
  const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length);
  if (short.length === 0) return true;
  return short.every(word => long.includes(word));
}

app.get('/api/checkin-clinic', limitRequests('checkin-clinic', 60, 60000), async (req, res) => {
  try {
    res.json(publicClinicDetails(await loadCheckinClinic(req.query.doctorId)));
  } catch (error) {
    sendRouteError(res, "Check-in clinic", error);
  }
});

app.post('/api/qr-checkin', limitRequests('checkin', 20, 60000), async (req, res) => {
  try {
    const { doctorId, patientId, name, phone, countryCode, date, time } = req.body || {};
    const clinic = await loadCheckinClinic(doctorId);
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw httpError(400, "Invalid time");
    // The phone sends the clinic's local date, which is at most a day away from the server's
    const dayGap = Math.abs(Date.parse(date + 'T12:00:00Z') - Date.now());
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !(dayGap < 36 * 3600000)) throw httpError(400, "Please check the date on your phone");

    const store = admin.firestore();
    let patientRef = null;
    let newPatient = null;
    if (patientId !== undefined) {
      // Logged in on this phone
      const identity = await readIdentity(req);
      if (typeof patientId !== 'string' || !SAFE_ID.test(patientId) || !identity.patientIds.has(patientId)) throw httpError(403, "You can only check in yourself");
      patientRef = store.collection('patients').doc(patientId);
      if (!(await patientRef.get()).exists) throw httpError(404, "Patient not found");
    } else {
      const cleanName = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
      const country = String(countryCode || '').replace(/\D/g, '');
      const cleanPhone = country + String(phone || '').replace(/\D/g, '');
      if (!cleanName) throw httpError(400, "Please enter your name");
      if (!country || !/^\d{8,15}$/.test(cleanPhone)) throw httpError(400, "Please enter a valid phone number");
      if (!checkOtpRateLimit(`checkin_phone_${cleanPhone}`, 6, 3600000) || !checkOtpRateLimit(`checkin_doctor_${doctorId}`, 100, 3600000)) {
        throw httpError(429, "Too many check-ins. Please tell the reception.");
      }
      // The number is not verified here, so only records this clinic already has are matched.
      // A record from another clinic must not become visible to this doctor.
      const known = (await findRecordsByPhone('patients', cleanPhone))
        .find(d => (d.data().doctorIds || []).includes(doctorId) && samePersonName(d.data().name, cleanName));
      patientRef = known ? known.ref : store.collection('patients').doc();
      if (!known) {
        newPatient = {
          name: cleanName, email: '', phone: '+' + cleanPhone, countryCode: country, age: '', gender: '', blood: '', notes: '',
          doctorIds: [doctorId], source: 'qr-checkin', createdAt: new Date().toISOString()
        };
      }
    }

    const lockRef = store.collection('booking_locks').doc(`${doctorId}_${date}`);
    await store.runTransaction(async (tx) => {
      const [, daySnap] = await Promise.all([tx.get(lockRef), tx.get(dayAppointments(doctorId, date))]);
      // Someone who booked for today is marked as arrived instead of being added twice
      const booked = daySnap.docs.find(d => d.data().patientId === patientRef.id && d.data().status === 'waiting');
      const checkedInAt = new Date().toISOString();
      tx.set(lockRef, { updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      if (newPatient) tx.set(patientRef, newPatient);
      else tx.update(patientRef, { doctorIds: admin.firestore.FieldValue.arrayUnion(doctorId) });
      if (booked) {
        tx.update(booked.ref, { checkedInAt });
      } else {
        tx.set(store.collection('appointments').doc(), {
          doctorId, patientId: patientRef.id, date, time, status: 'waiting', notes: 'Walk-in / QR Check-in', checkedInAt
        });
      }
    });

    const details = publicClinicDetails(clinic);
    res.json({ success: true, name: details.name, clinicName: details.clinicName });

    const token = clinic.data().pushToken || clinic.data().fcmToken;
    if (token) {
      const who = newPatient ? newPatient.name : ((await patientRef.get()).data() || {}).name || 'A patient';
      sendPushMessage(token, 'Patient checked in', `${who} has arrived.`, { page: 'doc-appointments' })
        .catch(err => console.warn("Check-in push notice:", err.message));
    }
  } catch (error) {
    if (res.headersSent) return console.warn("Check-in follow-up notice:", error.message);
    sendRouteError(res, "QR check-in", error);
  }
});

// ===== PUSH NOTIFICATIONS API =====

// 1. Save or update user FCM/APNs push token in Firestore
app.post('/api/save-push-token', requireAuth, async (req, res) => {
  try {
    const { userId, role, pushToken } = req.body;
    if (!userId || !pushToken) {
      return res.status(400).json({ error: "Missing userId or pushToken" });
    }
    const ownIds = role === 'doctor' ? req.identity.doctorIds : req.identity.patientIds;
    if (!ownIds.has(userId)) {
      return res.status(403).json({ error: "You can only register your own device" });
    }
    if (!adminApp) {
      return res.status(500).json({ error: "Firebase Admin not initialized on server" });
    }
    const db = admin.firestore();
    const collection = role === 'doctor' ? 'doctors' : 'patients';
    await db.collection(collection).doc(userId).set({
      pushToken: pushToken,
      pushTokenUpdatedAt: new Date().toISOString()
    }, { merge: true });

    console.log(`⚡️ [Push] Token registered in Firestore for ${role} ${userId}`);
    res.json({ success: true });
  } catch (error) {
    console.error("Error saving push token:", error);
    res.status(500).json({ error: error.message });
  }
});

// Who may notify whom: a doctor their own patients, a patient their own doctors
async function findPushTarget(identity, targetUserId) {
  const db = admin.firestore();
  const patient = await db.collection('patients').doc(targetUserId).get();
  if (patient.exists) {
    const linked = patient.data().doctorIds || [];
    if (identity.patientIds.has(targetUserId) || linked.some(id => identity.doctorIds.has(id))) return patient;
  }
  const doctor = await db.collection('doctors').doc(targetUserId).get();
  if (doctor.exists) {
    if (identity.doctorIds.has(targetUserId)) return doctor;
    const own = await db.getAll(...[...identity.patientIds].map(id => db.collection('patients').doc(id)));
    if (own.some(p => p.exists && (p.data().doctorIds || []).includes(targetUserId))) return doctor;
  }
  return null;
}

function sendPushMessage(token, title, body, data) {
  const payload = {
    token: token,
    notification: {
      title: title,
      body: body
    },
    data: {
      ...(data || {}),
      title: title,
      body: body,
      click_action: 'FLUTTER_NOTIFICATION_CLICK'
    },
    android: {
      priority: 'high',
      notification: {
        sound: 'default',
        channelId: 'medko_alerts',
        priority: 'max'
      }
    },
    apns: {
      payload: {
        aps: {
          sound: 'default',
          badge: 1
        }
      }
    }
  };
  return admin.messaging().send(payload);
}

// 2. Dispatch native push notification to target user
app.post('/api/send-push', requireAuth, limitRequests('push', 60, 60000), async (req, res) => {
  try {
    const { targetUserId, title, body, data } = req.body;
    if (!title || !body) {
      return res.status(400).json({ error: "Missing title or body" });
    }
    if (typeof targetUserId !== 'string' || !targetUserId || targetUserId.includes('/')) {
      return res.status(400).json({ error: "Missing targetUserId" });
    }

    const target = await findPushTarget(req.identity, targetUserId);
    if (!target) {
      return res.status(403).json({ error: "You can only notify your own patients or doctors" });
    }
    const token = target.data().pushToken || target.data().fcmToken;

    if (!token) {
      console.log(`ℹ️ [Push] No push token found for user ${targetUserId}. Stored notification only.`);
      return res.json({ sent: false, reason: "Target user has no push token registered" });
    }

    const response = await sendPushMessage(token, title, body, data);
    console.log(`⚡️ [Push] Notification sent to user ${targetUserId}: ${response}`);
    res.json({ sent: true, messageId: response });
  } catch (error) {
    console.error("⚡️ [Push] Failed to send notification:", error.message);
    res.status(500).json({ error: error.message });
  }
});

let razorpay = null;
try {
  if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
    console.log("⚡️ [DEBUG] Razorpay client initialized.");
  } else {
    console.warn("⚠️ RAZORPAY_KEY_ID / SECRET not provided in environment. Running Razorpay in fallback mode.");
  }
} catch (e) {
  console.warn("⚠️ Razorpay init warning:", e.message);
}

app.get('/razorpay-key', (req, res) => {
  res.json({ key_id: process.env.RAZORPAY_KEY_ID || '' });
});

// Create a subscription
app.post('/create-subscription', requireAuth, limitRequests('order', 20, 60000), async (req, res) => {
  try {
    const { plan_id } = req.body;
    
    const subscription = await razorpay.subscriptions.create({
      plan_id: plan_id,
      customer_notify: 1,
      total_count: 12, // For 1 year
      quantity: 1,
    });

    res.json({
      id: subscription.id,
      status: subscription.status,
    });
  } catch (error) {
    console.error("Razorpay Error:", error);
    res.status(500).json({ error: error.description || "Failed to create subscription" });
  }
});

// Create an order supporting all international currencies (USD, BRL, EUR, GBP, INR, etc.)
// ===== SUBSCRIPTION CHECK =====
// Doctors cannot write their own plan (see firestore.rules). The app sends its RevenueCat ID, and the
// server asks RevenueCat whether the App Store / Google Play plan is really paid.
const PRO_ENTITLEMENT = 'Medko Lite';

async function fetchStorePlan(appUserId) {
  const resp = await fetch('https://api.revenuecat.com/v1/subscribers/' + encodeURIComponent(appUserId), {
    headers: { Authorization: 'Bearer ' + process.env.REVENUECAT_SECRET_KEY },
    signal: AbortSignal.timeout(10000)
  });
  if (!resp.ok) throw new Error('RevenueCat answered ' + resp.status);
  const { subscriber } = await resp.json();
  const plan = subscriber?.entitlements?.[PRO_ENTITLEMENT];
  if (!plan) return null;

  // No end date means lifetime access; check again in a month
  let end = Date.now() + 30 * 86400000;
  if (plan.expires_date) {
    end = Math.max(Date.parse(plan.expires_date), Date.parse(plan.grace_period_expires_date) || 0);
  }
  if (!(end > Date.now())) return null;
  return {
    customerId: String(subscriber.original_app_user_id || appUserId),
    store: subscriber.subscriptions?.[plan.product_identifier]?.store || '',
    expiresAt: new Date(end).toISOString().slice(0, 10)
  };
}

app.post('/api/subscription/verify', requireAuth, requireOwnDoctorId, limitRequests('plan', 20, 60000), async (req, res) => {
  try {
    const { doctorId, appUserId } = req.body;
    if (typeof appUserId !== 'string' || !appUserId || appUserId.length > 200) throw httpError(400, "Invalid store account");
    if (!process.env.REVENUECAT_SECRET_KEY) {
      console.error("REVENUECAT_SECRET_KEY is not set, so subscriptions cannot be confirmed.");
      throw httpError(503, "Subscription check is not available right now");
    }

    let plan;
    try {
      plan = await fetchStorePlan(appUserId);
    } catch (e) {
      console.error("Subscription check failed:", e.message);
      throw httpError(502, "Could not reach the store. Please try again.");
    }
    if (!plan) return res.json({ active: false });

    const store = admin.firestore();
    const doctorRef = store.collection('doctors').doc(doctorId);
    const claimRef = store.collection('billing_accounts').doc(crypto.createHash('sha256').update(plan.customerId).digest('hex'));
    const subscription = {
      planId: 'pro',
      status: 'active',
      paymentId: plan.store.includes('app_store') ? 'apple_app_store_receipt' : 'google_play_receipt',
      expiresAt: plan.expiresAt,
      verifiedAt: new Date().toISOString()
    };
    await store.runTransaction(async tx => {
      const [doctorSnap, claimSnap] = await Promise.all([tx.get(doctorRef), tx.get(claimRef)]);
      if (!doctorSnap.exists) throw httpError(404, "Doctor profile not found");
      // One purchase unlocks one doctor
      const owner = claimSnap.exists ? claimSnap.data().doctorId : null;
      if (owner && owner !== doctorId && (await tx.get(store.collection('doctors').doc(owner))).exists) {
        throw httpError(409, "This subscription already belongs to another Medko account");
      }
      tx.set(claimRef, { doctorId, updatedAt: subscription.verifiedAt });
      tx.update(doctorRef, { subscription });
    });
    res.json({ active: true, subscription });
  } catch (error) {
    sendRouteError(res, "Subscription check", error);
  }
});

// ===== ADS PAYMENTS =====
// One payment buys 7 days of ads. ad_orders and ad_accounts can only be reached by the server.
const AD_WEEK_MS = 7 * 86400000;
const ADS_NOT_PAID = "Your paid ad week is over. Please pay to start your ads again.";

// Same currencies and daily budget limits as getDoctorMarketConfig() in the app
const AD_MARKETS = [
  { codes: ['55'], currency: 'BRL', min: 20, max: 300 },
  { codes: ['1'], currency: 'USD', min: 5, max: 100 },
  { codes: ['44'], currency: 'GBP', min: 5, max: 80 },
  { codes: ['34', '33', '49', '351', '39'], currency: 'EUR', min: 5, max: 90 },
  { codes: ['971'], currency: 'AED', min: 20, max: 350 },
  { codes: ['966'], currency: 'SAR', min: 20, max: 350 },
  { codes: ['52'], currency: 'MXN', min: 100, max: 2000 },
  { codes: ['57'], currency: 'COP', min: 20000, max: 400000 },
  { codes: ['91'], currency: 'INR', min: 300, max: 5000 }
];
function getAdMarket(phone) {
  return AD_MARKETS.find(m => m.codes.some(code => String(phone).startsWith(code))) || AD_MARKETS[1];
}

// Budget + 25% fee for 7 days, in the smallest unit (paise, centavos, cents)
function adWeekAmount(dailyBudget) {
  return Math.round(dailyBudget * 1.25 * 7) * 100;
}

// ===== ADS CURRENCY =====
// Google reads budgets and reports spend in the Google Ads account's own currency, while doctors
// pay in theirs. Every amount sent to or read from Google goes through these functions.
const RATES_FRESH_MS = 6 * 3600000;
const RATES_USABLE_MS = 48 * 3600000; // how long saved rates may be used while the rate services are down
const ADS_RATE_ERROR = "We could not check the exchange rate for your ads. Please try again in a few minutes.";
let adsAccountCurrency = null; // Google never lets an account change its currency
let savedRates = null;

async function getAdsAccountCurrency(customer) {
  if (!adsAccountCurrency) {
    const rows = await withTimeout(customer.query('SELECT customer.currency_code FROM customer LIMIT 1'), 5000, null);
    const code = rows?.[0]?.customer?.currency_code;
    if (!/^[A-Z]{3}$/.test(code || '')) throw new Error("Google did not return the account currency");
    adsAccountCurrency = code;
  }
  return adsAccountCurrency;
}

// How much of each currency one unit of `base` buys
async function loadRates(base) {
  if (savedRates && savedRates.base === base && Date.now() - savedRates.at < RATES_FRESH_MS) return savedRates.rates;
  const getJson = async url => {
    const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!resp.ok) throw new Error('answered ' + resp.status);
    return resp.json();
  };
  const read = (source, name) => source
    .then(rates => { if (!rates || typeof rates !== 'object') throw new Error('sent no rates'); return rates; })
    .catch(e => { console.warn(`Exchange rates: ${name} failed:`, e.message); return null; });
  const lower = base.toLowerCase();
  const [first, second] = await Promise.all([
    read(getJson(`https://open.er-api.com/v6/latest/${base}`).then(d => d.base_code === base && d.rates), 'open.er-api.com'),
    read(getJson(`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${lower}.min.json`).then(d => d[lower]), 'currency-api')
  ]);

  const rates = {};
  for (const { currency } of AD_MARKETS) {
    const found = [first?.[currency], second?.[currency.toLowerCase()]].filter(n => Number.isFinite(n) && n > 0);
    // A wrong rate would spend real money, so two services that disagree are not trusted
    if (found.length === 2 && Math.abs(found[0] / found[1] - 1) > 0.1) {
      console.error(`Exchange rates disagree for ${base}/${currency}:`, found);
    } else if (found.length) {
      rates[currency] = found[0];
    }
  }
  if (first || second) {
    savedRates = { base, rates, at: Date.now() };
    return rates;
  }
  if (savedRates && savedRates.base === base && Date.now() - savedRates.at < RATES_USABLE_MS) return savedRates.rates;
  throw new Error("no exchange rates available");
}

// Units of `currency` in one unit of the Google Ads account's currency
async function getAdsRate(customer, currency) {
  try {
    const base = await getAdsAccountCurrency(customer);
    if (currency === base) return 1;
    const rate = (await loadRates(base))[currency];
    if (!rate) throw new Error(`no rate for ${base}/${currency}`);
    return rate;
  } catch (e) {
    console.error("Ads currency check failed:", e.message);
    throw httpError(503, ADS_RATE_ERROR);
  }
}

// A doctor's daily budget as the amount_micros Google expects
async function toGoogleBudget(customer, budget, currency) {
  const amount = Number(budget) / await getAdsRate(customer, currency);
  // Google only accepts amounts it can bill, so round down to a whole unit, or to cents when small
  const micros = amount >= 100 ? Math.floor(amount + 1e-6) * 1000000 : Math.floor(amount * 100 + 1e-6) * 10000;
  if (!(micros > 0)) throw httpError(400, "Invalid budget");
  return micros;
}

// ===== ADS CALL NUMBER =====
// Google needs the country and the number inside that country separately.
// Same countries as COUNTRIES_LIST in the app, with the shortest and longest number in each.
const CALL_COUNTRIES = [
  ['91', 'IN', 10, 10], ['55', 'BR', 10, 11], ['1', 'US', 10, 10], ['44', 'GB', 9, 10], ['971', 'AE', 8, 9],
  ['966', 'SA', 8, 9], ['964', 'IQ', 8, 10], ['961', 'LB', 7, 8], ['61', 'AU', 9, 9], ['49', 'DE', 7, 11],
  ['33', 'FR', 9, 9], ['34', 'ES', 9, 9], ['351', 'PT', 9, 9], ['52', 'MX', 10, 10], ['54', 'AR', 10, 11],
  ['57', 'CO', 10, 10], ['65', 'SG', 8, 8], ['60', 'MY', 8, 10], ['63', 'PH', 8, 10], ['27', 'ZA', 9, 9],
  ['234', 'NG', 8, 10], ['20', 'EG', 8, 10]
].map(([code, country, min, max]) => ({ code, country, min, max }));
// Canada shares +1 with the USA
const CANADA_AREAS = new Set(('204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 403 416 418 428 431 437 438 450 460 468 474 ' +
  '506 514 519 548 579 581 584 587 604 613 639 647 672 683 705 709 742 753 778 780 782 807 819 825 867 873 879 902 905 942').split(' '));

function callNumberIn(place, digits) {
  let number = digits.replace(/^0+/, ''); // the 0 dialled only inside the country
  if (place.country === 'MX' && number.length === 11 && number.startsWith('1')) number = number.slice(1); // old mobile prefix
  if (number.length < place.min || number.length > place.max) return null;
  return { country: place.country === 'US' && CANADA_AREAS.has(number.slice(0, 3)) ? 'CA' : place.country, number };
}

// Split a typed number into { country, number }, or null if it cannot be called.
// `ownPhone` is the doctor's verified login number; a number typed without a country is in the same one.
function readCallNumber(typed, ownPhone) {
  const text = String(typed || '').replace(/\(0\)/g, '').trim();
  const digits = text.replace(/\D/g, '');
  const countryOf = full => CALL_COUNTRIES.find(c => full.startsWith(c.code));
  const international = full => {
    const place = countryOf(full);
    return place ? callNumberIn(place, full.slice(place.code.length)) : null;
  };
  if (!digits) return null;
  if (text.startsWith('+') || digits === ownPhone) return international(digits);
  if (digits.startsWith('00')) return international(digits.slice(2));
  const home = countryOf(String(ownPhone || ''));
  if (!home) return null;
  return callNumberIn(home, digits) || (digits.startsWith(home.code) ? callNumberIn(home, digits.slice(home.code.length)) : null);
}

// Show this number on the campaign's call button, replacing a different one.
// A failure is logged only: the ads still work through their link.
async function setCallNumber(customer, campaign, doctorId, callNumber) {
  if (!callNumber) {
    console.warn(`[Google Ads] No usable phone number for ${doctorId}, ads run without a call button`);
    return;
  }
  try {
    const current = (await customer.query(`
      SELECT campaign_asset.resource_name, asset.call_asset.country_code, asset.call_asset.phone_number
      FROM campaign_asset
      WHERE campaign.resource_name = '${campaign}' AND campaign_asset.field_type = 'CALL' AND campaign_asset.status != 'REMOVED'
    `)).filter(row => row.campaign_asset);
    const isSame = row => row.asset?.call_asset?.country_code === callNumber.country &&
      String(row.asset.call_asset.phone_number || '').replace(/\D/g, '') === callNumber.number;
    if (!current.some(isSame)) {
      const result = await customer.assets.create([{
        name: `Medko_CallAsset_${doctorId}_${Date.now()}`,
        type: 'CALL',
        call_asset: { country_code: callNumber.country, phone_number: callNumber.number }
      }]);
      const asset = result.results ? result.results[0] : (Array.isArray(result) ? result[0] : result);
      await customer.campaignAssets.create([{ campaign, asset: asset.resource_name, field_type: 'CALL' }]);
    }
    // Removed last, so the ad is never left without a number
    const old = current.filter(row => !isSame(row)).map(row => row.campaign_asset.resource_name);
    if (old.length) await customer.campaignAssets.remove(old);
  } catch (e) {
    console.error(`[Google Ads] Could not set the call number for ${doctorId}:`, e.message);
  }
}

app.post('/create-order', requireAuth, limitRequests('order', 20, 60000), async (req, res) => {
  try {
    // Orders are only used to pay for ads. Never take money for ads that cannot run.
    if (!getCustomer()) throw httpError(503, ADS_UNAVAILABLE);
    if (!razorpay) throw httpError(503, "Payments are not available right now");

    const notes = req.body.notes || {};
    const { doctorId } = notes;
    if (typeof doctorId !== 'string' || !SAFE_ID.test(doctorId) || !req.identity.doctorIds.has(doctorId)) {
      throw httpError(403, "You can only pay for your own account");
    }
    // The server sets the price. An amount sent by the app is ignored.
    const market = getAdMarket(req.identity.phone);
    const dailyBudget = Number(notes.dailyBudget);
    if (String(req.body.currency || market.currency).toUpperCase() !== market.currency) {
      throw httpError(400, `Please pay in ${market.currency}`);
    }
    if (!Number.isInteger(dailyBudget) || dailyBudget < market.min || dailyBudget > market.max) {
      throw httpError(400, `Daily budget must be between ${market.min} and ${market.max} ${market.currency}`);
    }

    // Older apps may send no number; their ads use the login number
    if (notes.phone && !readCallNumber(notes.phone, req.identity.phone)) {
      throw httpError(400, "Please check the phone number for your ads. Include the country code, for example +55.");
    }
    // Never take money for a budget that cannot be converted for Google
    await toGoogleBudget(getCustomer(), dailyBudget, market.currency);

    const amount = adWeekAmount(dailyBudget);
    const order = await razorpay.orders.create({
      amount,
      currency: market.currency,
      receipt: 'ads_' + Date.now(),
      notes: {
        doctorId,
        doctorName: String(notes.doctorName || '').slice(0, 200),
        phone: String(notes.phone || '').slice(0, 30),
        location: String(notes.location || '').slice(0, 200),
        dailyBudget,
        weeklyTotal: amount / 100,
        currency: market.currency
      }
    });
    // Remembered so the payment is found even if the app closes right after paying
    await admin.firestore().collection('ad_orders').doc(order.id).set({
      doctorId, dailyBudget, amount, currency: market.currency, settled: false, createdAt: Date.now()
    });
    res.json(order);
  } catch (error) {
    sendRouteError(res, "Create order", error);
  }
});

// The completed payment for an order, straight from Razorpay, or null
async function findOrderPayment(orderId, amount, currency) {
  const { items = [] } = await razorpay.orders.fetchPayments(orderId);
  const matching = items.filter(p => p.amount === amount && p.currency === currency && !p.amount_refunded);
  const captured = matching.find(p => p.status === 'captured');
  if (captured) return captured;
  const authorized = matching.find(p => p.status === 'authorized');
  if (!authorized) return null;
  try {
    // Razorpay returns uncaptured money to the customer, so collect it before starting ads
    await razorpay.payments.capture(authorized.id, amount, currency);
  } catch (e) {
    // Razorpay may have captured it by itself in the meantime
    const now = await razorpay.payments.fetch(authorized.id);
    if (now.status !== 'captured') throw new Error(e.error?.description || e.message || 'capture failed');
  }
  return authorized;
}

// An order made before the server kept its own list of orders
async function findOlderOrder(doctorId) {
  try {
    const store = admin.firestore();
    const orderId = (await store.collection('doctors').doc(doctorId).get()).data()?.adsConfig?.lastOrderId;
    if (typeof orderId !== 'string' || !/^order_\w+$/.test(orderId)) return null;
    if ((await store.collection('ad_orders').doc(orderId).get()).exists) return null;
    const order = await razorpay.orders.fetch(orderId);
    const dailyBudget = Number(order.notes?.dailyBudget);
    if (order.notes?.doctorId !== doctorId || !(dailyBudget > 0) || order.amount < adWeekAmount(dailyBudget)) return null;
    return { id: orderId, dailyBudget, amount: order.amount, currency: order.currency, older: true };
  } catch (e) {
    console.warn("Older ads order not usable:", e.error?.description || e.message);
    return null;
  }
}

// Adds newly completed payments to the doctor's account.
// Returns { budget, currency, paidUntil } while a paid week is running, otherwise null.
async function getPaidAdWeek(doctorId) {
  const store = admin.firestore();
  const accountRef = store.collection('ad_accounts').doc(doctorId);
  let checkFailed = false;

  if (razorpay) {
    const snap = await store.collection('ad_orders').where('doctorId', '==', doctorId).where('settled', '==', false).get();
    const orders = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(o => o.createdAt > Date.now() - 30 * 86400000)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 10)
      .reverse(); // oldest first, so the latest budget wins
    const older = await findOlderOrder(doctorId);
    if (older) orders.unshift(older);

    for (const order of orders) {
      try {
        const payment = await findOrderPayment(order.id, order.amount, order.currency);
        if (!payment) continue;
        const orderRef = store.collection('ad_orders').doc(order.id);
        await store.runTransaction(async tx => {
          const [orderSnap, accountSnap] = await Promise.all([tx.get(orderRef), tx.get(accountRef)]);
          if (orderSnap.exists && orderSnap.data().settled) return; // already counted
          const now = Date.now();
          // An older order was already used from the day it was paid
          const bought = order.older ? Math.max(0, payment.created_at * 1000 + AD_WEEK_MS - now) : AD_WEEK_MS;
          tx.set(orderRef, {
            doctorId, dailyBudget: order.dailyBudget, amount: order.amount, currency: order.currency,
            createdAt: order.createdAt || payment.created_at * 1000, settled: true, paymentId: payment.id, settledAt: now
          });
          if (!bought) return;
          // Days left from an earlier payment keep their value when the budget changes
          const account = accountSnap.exists ? accountSnap.data() : { paidUntil: 0, budget: 0 };
          let left = Math.max(0, account.paidUntil - now) * (account.budget / order.dailyBudget);
          if (left && account.currency !== order.currency) {
            // The doctor moved to a number from another country
            const customer = getCustomer();
            if (!customer) throw new Error("Google Ads is not connected");
            left *= await getAdsRate(customer, order.currency) / await getAdsRate(customer, account.currency);
          }
          tx.set(accountRef, { budget: order.dailyBudget, currency: order.currency, paidUntil: Math.round(now + bought + left) }, { merge: true });
        });
      } catch (e) {
        checkFailed = true;
        console.error(`Ads payment check failed for ${order.id}:`, e.error?.description || e.message);
      }
    }
  }

  const account = (await accountRef.get()).data();
  if (account && account.paidUntil > Date.now()) {
    return { budget: account.budget, currency: account.currency, paidUntil: account.paidUntil };
  }
  if (checkFailed) throw httpError(502, "Could not check your payment. Please try again in a minute.");
  return null;
}

// Reject a budget above what was paid for. Returns the currency it was paid in.
async function checkPaidBudget(identity, budget) {
  if (!(Number(budget) > 0)) throw httpError(400, "Invalid budget");
  for (const id of identity.doctorIds) {
    const week = SAFE_ID.test(id) ? await getPaidAdWeek(id) : null;
    if (week && Number(budget) <= week.budget) return week.currency;
  }
  throw httpError(402, "Please pay for this budget first");
}

// Pause a doctor's campaign and record it. Throws if Google could not be reached.
async function stopCampaign(customer, doctorId) {
  // Not findDoctorCampaign(): it hides errors, and an error must not look like "nothing to pause"
  const found = await customer.query(`SELECT campaign.resource_name FROM campaign WHERE campaign.name = 'Medko_Doc_${doctorId}' AND campaign.status = 'ENABLED'`);
  if (found.length) {
    await customer.campaigns.update(found.map(c => ({ resource_name: c.campaign.resource_name, status: 'PAUSED' })));
  }
  const accountRef = admin.firestore().collection('ad_accounts').doc(doctorId);
  if ((await accountRef.get()).exists) await accountRef.update({ running: false });
  const list = loadAdsRegistry();
  const entry = list.find(d => d.id === doctorId);
  if (entry) {
    entry.enabled = false;
    saveAdsRegistry(list);
  }
}

// Pause campaigns whose paid week is over
async function pauseUnpaidAds() {
  const customer = getCustomer();
  if (!customer || !adminApp) return;
  const store = admin.firestore();
  const running = await store.collection('ad_accounts').where('running', '==', true).get();
  for (const snap of running.docs) {
    if (snap.data().paidUntil > Date.now()) continue;
    try {
      // The doctor may have paid again without reopening the ads page
      if (await getPaidAdWeek(snap.id)) continue;
      await stopCampaign(customer, snap.id);
      await store.collection('doctors').doc(snap.id).update({ 'adsConfig.enabled': false })
        .catch(e => console.warn("Ads status note:", e.message));
      console.log(`[Google Ads] Paid week over, paused ads for ${snap.id}`);
    } catch (e) {
      console.error(`Could not pause ads for ${snap.id}, will retry:`, e.message);
    }
  }
}
const AD_CHECK_MS = Number(process.env.AD_CHECK_MS) || 15 * 60000;
setInterval(() => pauseUnpaidAds().catch(e => console.error("Ads check failed:", e.message)), AD_CHECK_MS);
setTimeout(() => pauseUnpaidAds().catch(e => console.error("Ads check failed:", e.message)), Math.min(AD_CHECK_MS, 20000));

// ===== PRIVATE LOCAL ADMIN DASHBOARD =====
const REGISTRY_FILE = path.join(__dirname, 'ads_registry.json');

function loadAdsRegistry() {
  if (fs.existsSync(REGISTRY_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    } catch (e) {
      console.error("Error reading ads registry:", e);
    }
  }
  return [];
}

function saveAdsRegistry(list) {
  try {
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (e) {
    console.error("Error saving ads registry:", e);
  }
}

const LEADS_FILE = path.join(__dirname, 'expert_leads.json');

function loadExpertLeads() {
  if (fs.existsSync(LEADS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(LEADS_FILE, 'utf8'));
    } catch (e) {
      console.error("Error reading expert leads:", e);
    }
  }
  return [];
}

function saveExpertLead(lead) {
  try {
    const list = loadExpertLeads();
    list.unshift(lead);
    fs.writeFileSync(LEADS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (e) {
    console.error("Error saving expert lead:", e);
  }
}

async function sendExpertLeadEmail(lead) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.log("ℹ️ [Resend Note] RESEND_API_KEY not configured in .env yet. Lead saved locally and in Firestore.");
    return false;
  }

  const { doctorName, email, whatsapp, city, specialty, budgetTier, lang, timestamp } = lead;

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #E2E8F0; border-radius: 12px; background: #FFFFFF;">
      <div style="background: #EFF6FF; padding: 16px; border-radius: 10px; margin-bottom: 20px; border: 1px solid #BFDBFE;">
        <h2 style="margin: 0; color: #1E3A8A; font-size: 1.25rem;">New Google Ads Expert Setup Request</h2>
        <p style="margin: 4px 0 0; color: #2563EB; font-size: 0.88rem;">A doctor has requested assisted campaign setup</p>
      </div>

      <table style="width: 100%; border-collapse: collapse; font-size: 0.95rem; line-height: 1.6; margin-bottom: 24px;">
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600; width: 140px;">Doctor Name:</td>
          <td style="padding: 10px 0; color: #0F172A; font-weight: 700;">Dr. ${doctorName}</td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Doctor Email:</td>
          <td style="padding: 10px 0; color: #2563EB; font-weight: 700;"><a href="mailto:${email}" style="color: #2563EB;">${email}</a></td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">WhatsApp (Opt):</td>
          <td style="padding: 10px 0; color: #0F172A;">${whatsapp || 'Not provided'}</td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Specialty / Focus:</td>
          <td style="padding: 10px 0; color: #0F172A; font-weight: 600;">${specialty || 'General Consultation'}</td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Target City / Area:</td>
          <td style="padding: 10px 0; color: #0F172A; font-weight: 600;">${city}</td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Preferred Budget:</td>
          <td style="padding: 10px 0; color: #16A34A; font-weight: 700;">${budgetTier || 'Standard Growth'}</td>
        </tr>
        <tr>
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Doctor Language:</td>
          <td style="padding: 10px 0; color: #0F172A; text-transform: uppercase;">${lang || 'en'}</td>
        </tr>
      </table>

      <div style="background: #F8FAFC; border: 1px dashed #CBD5E1; border-radius: 10px; padding: 16px; text-align: center;">
        <p style="margin: 0 0 12px; font-size: 0.85rem; color: #475569;">Click below to reply directly to Dr. ${doctorName} with the campaign procedure:</p>
        <a href="mailto:${email}?subject=${encodeURIComponent('Medko: Your Google Ads Clinic Campaign Strategy')}" style="background: #2563EB; color: #FFFFFF; text-decoration: none; font-weight: 700; padding: 10px 20px; border-radius: 8px; display: inline-block; font-size: 0.9rem;">
          Reply to Dr. ${doctorName}
        </a>
      </div>
    </div>
  `;

  try {
    let fetchFn = globalThis.fetch;
    if (!fetchFn) {
      try { fetchFn = require('node-fetch'); } catch (e) {}
    }

    const targetRecipient = process.env.ADMIN_ALERT_EMAIL || 'info@medko.app';
    const fallbackRecipient = 'bhagat.kapil1991@gmail.com';

    let res = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Medko Ads Concierge <onboarding@resend.dev>',
        to: [targetRecipient],
        reply_to: email,
        subject: `[New Ad Lead] Dr. ${doctorName} (${city}) - ${specialty}`,
        html: htmlBody
      })
    });

    let data = await res.json();

    // If unverified domain restriction applies, route directly to account owner email
    if (res.status === 403 && data && data.message && data.message.includes('bhagat.kapil1991@gmail.com')) {
      console.log(`ℹ️ [Resend Note] Routing alert to verified account owner email (${fallbackRecipient})...`);
      res = await fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: 'Medko Ads Concierge <onboarding@resend.dev>',
          to: [fallbackRecipient],
          reply_to: email,
          subject: `[New Ad Lead] Dr. ${doctorName} (${city}) - ${specialty}`,
          html: htmlBody
        })
      });
      data = await res.json();
    }

    console.log("⚡️ [Resend Email Notification dispatched]:", data);
    return true;
  } catch (err) {
    console.error("Resend delivery warning:", err.message);
    return false;
  }
}

const ISSUES_FILE = path.join(__dirname, 'issue_reports.json');

function loadIssueReports() {
  if (fs.existsSync(ISSUES_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(ISSUES_FILE, 'utf8'));
    } catch (e) {
      console.error("Error reading issue reports:", e);
    }
  }
  return [];
}

function saveIssueReport(report) {
  try {
    const list = loadIssueReports();
    list.unshift(report);
    fs.writeFileSync(ISSUES_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (e) {
    console.error("Error saving issue report:", e);
  }
}

async function sendIssueReportEmail(report) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.log("ℹ️ [Resend Note] RESEND_API_KEY not configured. Issue report saved locally and in Firestore.");
    return false;
  }

  const { userName, userRole, category, description, email, phone, lang, platform, createdAt } = report;

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #E2E8F0; border-radius: 12px; background: #FFFFFF;">
      <div style="background: #FEF3C7; padding: 16px; border-radius: 10px; margin-bottom: 20px; border: 1px solid #FDE68A;">
        <h2 style="margin: 0; color: #92400E; font-size: 1.25rem;">New User Issue / Support Report</h2>
        <p style="margin: 4px 0 0; color: #B45309; font-size: 0.88rem;">Category: <strong>${category || 'General'}</strong> &bull; From: <strong>${userName || 'User'}</strong> (${userRole || 'User'})</p>
      </div>

      <div style="background: #FFFBEB; border-left: 4px solid #D97706; padding: 14px 16px; margin-bottom: 20px; border-radius: 4px;">
        <div style="font-weight: 700; color: #78350F; font-size: 0.85rem; text-transform: uppercase; margin-bottom: 4px;">Issue Description:</div>
        <div style="color: #1F2937; font-size: 0.95rem; line-height: 1.5; white-space: pre-wrap;">${description}</div>
      </div>

      <table style="width: 100%; border-collapse: collapse; font-size: 0.92rem; line-height: 1.6; margin-bottom: 24px;">
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600; width: 140px;">Reporter:</td>
          <td style="padding: 10px 0; color: #0F172A; font-weight: 700;">${userName} (${userRole})</td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Email:</td>
          <td style="padding: 10px 0; color: #2563EB; font-weight: 700;"><a href="mailto:${email}" style="color: #2563EB;">${email}</a></td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Phone:</td>
          <td style="padding: 10px 0; color: #0F172A;">${phone || 'Not provided'}</td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Platform / OS:</td>
          <td style="padding: 10px 0; color: #0F172A;">${platform || 'Web App'}</td>
        </tr>
        <tr style="border-bottom: 1px solid #F1F5F9;">
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Language:</td>
          <td style="padding: 10px 0; color: #0F172A; text-transform: uppercase;">${lang || 'en'}</td>
        </tr>
        <tr>
          <td style="padding: 10px 0; color: #64748B; font-weight: 600;">Reported At:</td>
          <td style="padding: 10px 0; color: #64748B;">${createdAt || new Date().toISOString()}</td>
        </tr>
      </table>

      <div style="background: #F8FAFC; border: 1px dashed #CBD5E1; border-radius: 10px; padding: 16px; text-align: center;">
        <p style="margin: 0 0 12px; font-size: 0.85rem; color: #475569;">Click below to reply directly to ${userName}:</p>
        <a href="mailto:${email}?subject=${encodeURIComponent('Medko Support: Regarding your issue report')}" style="background: #D97706; color: #FFFFFF; text-decoration: none; font-weight: 700; padding: 10px 20px; border-radius: 8px; display: inline-block; font-size: 0.9rem;">
          Reply to ${userName}
        </a>
      </div>
    </div>
  `;

  try {
    let fetchFn = globalThis.fetch;
    if (!fetchFn) {
      try { fetchFn = require('node-fetch'); } catch (e) {}
    }

    const targetRecipient = process.env.ADMIN_ALERT_EMAIL || 'info@medko.app';
    const fallbackRecipient = 'bhagat.kapil1991@gmail.com';

    let res = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Medko Support <onboarding@resend.dev>',
        to: [targetRecipient],
        reply_to: email,
        subject: `[Medko Issue Report] ${category}: ${userName} (${userRole})`,
        html: htmlBody
      })
    });

    let data = await res.json();

    if (res.status === 403 && data && data.message && data.message.includes('bhagat.kapil1991@gmail.com')) {
      console.log(`ℹ️ [Resend Note] Routing issue report alert to verified account owner email (${fallbackRecipient})...`);
      res = await fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: 'Medko Support <onboarding@resend.dev>',
          to: [fallbackRecipient],
          reply_to: email,
          subject: `[Medko Issue Report] ${category}: ${userName} (${userRole})`,
          html: htmlBody
        })
      });
      data = await res.json();
    }

    console.log("⚡️ [Resend Issue Report Email dispatched]:", data);
    return true;
  } catch (err) {
    console.error("Resend delivery warning for issue report:", err.message);
    return false;
  }
}

// There is no built-in password: remote access stays closed until ADMIN_SECRET is set
function isAdminToken(token) {
  const secret = process.env.ADMIN_SECRET;
  if (!secret || typeof token !== 'string' || !token) return false;
  const hash = value => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(hash(token), hash(secret));
}

function requireLocalAdmin(req, res, next) {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || '';
  const providedToken = req.query.token || req.headers['x-admin-token'];

  // Allow if valid admin secret token is provided
  if (isAdminToken(providedToken)) {
    return next();
  }

  // Stop someone from trying many passwords
  if (providedToken && !checkOtpRateLimit(`admin_${req.ip}`, 20, 15 * 60000)) {
    return res.status(429).json({ error: "Too many wrong passwords. Please wait 15 minutes." });
  }

  // If request arrives via an external proxy (x-forwarded-for present), it is not a direct local request
  if (forwarded) {
    return res.status(403).send('<h2>403 Forbidden: Admin dashboard is only accessible locally or with valid admin token.</h2>');
  }

  const isLocalIp = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.includes('127.0.0.1');
  if (!isLocalIp) {
    return res.status(403).send('<h2>403 Forbidden: Admin dashboard is only accessible locally from this machine.</h2>');
  }
  next();
}

// The page itself holds no data: it asks for the password and then loads /api/admin/...
app.get('/admin', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Everything comes from the database: files next to the server are lost at every update
app.get('/api/admin/data', requireLocalAdmin, async (req, res) => {
  try {
    if (!adminApp) throw httpError(503, "The database is not connected");
    const store = admin.firestore();
    const newest = name => store.collection(name).orderBy('createdAt', 'desc').limit(200).get().then(snap => snap.docs.map(d => d.data()));
    const [accounts, doctorCount, expertLeads, issueReports] = await Promise.all([
      store.collection('ad_accounts').get(),
      store.collection('doctors').count().get(),
      newest('expert_ad_requests'),
      newest('issue_reports')
    ]);
    const doctors = accounts.empty ? [] : await store.getAll(...accounts.docs.map(a => store.collection('doctors').doc(a.id)));

    const weekly = {}; // per currency: rupees and reais cannot be added up
    const countries = {};
    const campaigns = accounts.docs.map((snap, i) => {
      const account = snap.data();
      const doctor = doctors[i].data() || {};
      const phone = doctor.adsConfig?.phone || doctor.phone || '';
      const digits = String(doctor.phone || snap.id).replace(/\D/g, '');
      const country = ['55', '91', '1'].find(code => digits.startsWith(code));
      const currency = account.currency || 'INR';
      const dailyBudget = Number(account.budget) || 0;
      const weeklySpend = dailyBudget * 7;
      const weeklyTotal = Math.round(dailyBudget * 1.25 * 7); // the price the doctor pays, 25% is the platform's
      const enabled = account.running === true && account.paidUntil > Date.now();
      const label = country ? '+' + country : 'Other';
      countries[label] = (countries[label] || 0) + 1;
      if (enabled) {
        const sum = weekly[currency] = weekly[currency] || { spend: 0, fee: 0, billed: 0 };
        sum.spend += weeklySpend;
        sum.fee += weeklyTotal - weeklySpend;
        sum.billed += weeklyTotal;
      }
      return {
        id: snap.id, name: doctor.name || 'Doctor', specialty: doctor.specialization || '', phone,
        location: doctor.adsConfig?.location || '', country: label, currency, dailyBudget, weeklyTotal,
        weeklyCut: weeklyTotal - weeklySpend, enabled, paidUntil: account.paidUntil || 0
      };
    });

    res.json({
      totalDoctors: doctorCount.data().count,
      activeAdsCount: campaigns.filter(c => c.enabled).length,
      weekly, countries, campaigns, expertLeads, issueReports
    });
  } catch (error) {
    sendRouteError(res, "Admin data", error);
  }
});

app.post('/api/admin/toggle-ad', requireLocalAdmin, async (req, res) => {
  try {
    const { doctorId, enabled } = req.body || {};
    if (typeof doctorId !== 'string' || !SAFE_ID.test(doctorId)) throw httpError(400, "Missing doctorId");
    const customer = getCustomer();
    if (!customer) throw httpError(503, "Google Ads is not connected");
    if (enabled) {
      // Only inside a week the doctor has paid for
      if (!await getPaidAdWeek(doctorId)) throw httpError(402, "This doctor has no paid ad week, so the ads cannot be started.");
      const existing = await findDoctorCampaign(customer, doctorId);
      if (!existing) throw httpError(404, "This doctor has no ad yet. They must start it once in the app.");
      await admin.firestore().collection('ad_accounts').doc(doctorId).set({ running: true }, { merge: true });
      await customer.campaigns.update([{ resource_name: existing.campaign.resource_name, status: 'ENABLED' }]);
    } else {
      await stopCampaign(customer, doctorId);
    }
    await admin.firestore().collection('doctors').doc(doctorId).update({ 'adsConfig.enabled': !!enabled })
      .catch(e => console.warn("Ads status note:", e.message));
    res.json({ success: true, doctorId, enabled: !!enabled });
  } catch (error) {
    sendRouteError(res, "Admin ads", error);
  }
});

// ===== GOOGLE ADS API INTEGRATION =====

const hasGoogleAdsCreds = !!(
  process.env.GOOGLE_ADS_CLIENT_ID &&
  process.env.GOOGLE_ADS_CLIENT_SECRET &&
  process.env.GOOGLE_ADS_REFRESH_TOKEN &&
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN &&
  process.env.GOOGLE_ADS_MCC_CUSTOMER_ID
);

const isGoogleAdsLiveEnabled = (process.env.GOOGLE_ADS_LIVE_ENABLED === 'true') && hasGoogleAdsCreds;

let googleAdsClient;

function withTimeout(promise, ms = 4000, fallback = null) {
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      console.warn(`[Timeout] Google Ads operation exceeded ${ms}ms limit, falling back smoothly.`);
      resolve(fallback);
    }, ms);
  });
  return Promise.race([
    promise.then(res => { clearTimeout(timer); return res; }).catch(err => { clearTimeout(timer); throw err; }),
    timeout
  ]);
}

function getCustomer() {
  if (!isGoogleAdsLiveEnabled) {
    return null;
  }
  if (!googleAdsClient) {
    try {
      console.log("⚡️ [DEBUG] Loading Google Ads API library lazily...");
      const { GoogleAdsApi } = require('google-ads-api');
      googleAdsClient = new GoogleAdsApi({
        client_id: process.env.GOOGLE_ADS_CLIENT_ID,
        client_secret: process.env.GOOGLE_ADS_CLIENT_SECRET,
        developer_token: process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
      });
      console.log("Google Ads API Client initialized successfully.");
    } catch (err) {
      console.error("Failed to initialize Google Ads client lazily:", err);
      return null;
    }
  }
  const targetCustomerId = (process.env.GOOGLE_ADS_CLIENT_CUSTOMER_ID || process.env.GOOGLE_ADS_MCC_CUSTOMER_ID).replace(/-/g, '');
  const mccCustomerId = process.env.GOOGLE_ADS_MCC_CUSTOMER_ID.replace(/-/g, '');

  return googleAdsClient.Customer({
    customer_id: targetCustomerId,
    refresh_token: process.env.GOOGLE_ADS_REFRESH_TOKEN,
    login_customer_id: mccCustomerId,
  });
}

async function findDoctorCampaign(customer, doctorId) {
  try {
    const queryPromise = customer.query(`
      SELECT campaign.id, campaign.resource_name, campaign.status, campaign.campaign_budget 
      FROM campaign 
      WHERE campaign.name = 'Medko_Doc_${doctorId}'
    `);
    const campaigns = await withTimeout(queryPromise, 3500, null);
    return campaigns && campaigns.length > 0 ? campaigns[0] : null;
  } catch (error) {
    console.error("Error querying campaign:", error.message);
    return null;
  }
}

const NEGATIVE_KEYWORDS = [
  'job', 'jobs', 'salary', 'salaries', 'course', 'courses', 'education', 
  'free', 'training', 'classes', 'career', 'careers', 'hiring', 'resume', 'cv'
];

async function generateDoctorKeywords(customer, specialty, location) {
  const cleanSpecialty = (specialty || 'doctor').toLowerCase();
  const cleanLocation = (location || 'your city').toLowerCase();

  const defaultList = [
    `${cleanSpecialty} in ${cleanLocation}`,
    `best ${cleanSpecialty} near me`,
    `book ${cleanSpecialty} appointment`,
    `dr ${cleanSpecialty} clinic`
  ];

  if (!customer) {
    // Simulated Mode: Return 20-30 realistic keywords based on specialty and location
    const simulatedIdeas = [
      `${cleanSpecialty} in ${cleanLocation}`,
      `best ${cleanSpecialty} in ${cleanLocation}`,
      `top ${cleanSpecialty} near me`,
      `find a ${cleanSpecialty} nearby`,
      `${cleanSpecialty} clinic in ${cleanLocation}`,
      `book ${cleanSpecialty} appointment ${cleanLocation}`,
      `local ${cleanSpecialty} doctors`,
      `certified ${cleanSpecialty} specialist`,
      `emergency ${cleanSpecialty} care`,
      `family ${cleanSpecialty} doctor`,
      `${cleanSpecialty} consultation online`,
      `${cleanSpecialty} clinic timings`,
      `cost of ${cleanSpecialty} treatment`,
      `reviews of ${cleanSpecialty} in ${cleanLocation}`,
      `best clinic for ${cleanSpecialty}`,
      `${cleanSpecialty} contact number`,
      `private ${cleanSpecialty} clinic`,
      `affordable ${cleanSpecialty} treatment`,
      `${cleanSpecialty} medical center`,
      `nearest ${cleanSpecialty} clinic`,
      `recommended ${cleanSpecialty} specialist`,
      `${cleanSpecialty} appointment book`
    ];
    return simulatedIdeas;
  }

  try {
    let geoTargetResource = null;
    if (location && location !== 'India' && location !== 'your city') {
      const geoResults = await customer.query(`
        SELECT geo_target_constant.resource_name 
        FROM geo_target_constant 
        WHERE geo_target_constant.name = '${gaqlText(location)}' AND geo_target_constant.status = 'ENABLED'
        LIMIT 1
      `);
      if (geoResults.length > 0) {
        geoTargetResource = geoResults[0].geo_target_constant.resource_name;
      }
    }

    const options = {
      keyword_seed: {
        keywords: [specialty, `${specialty} clinic`, `${specialty} doctor`]
      },
      language: 'languages/1000', // English language ID is 1000
      keyword_plan_network: 'GOOGLE_SEARCH'
    };

    if (geoTargetResource) {
      options.geo_target_constants = [geoTargetResource];
    }

    const response = await customer.keywordPlanIdeas.generateKeywordIdeas(options);
    
    if (response && Array.isArray(response)) {
      const keywords = response.map(idea => idea.text).filter(Boolean);
      if (keywords.length > 0) {
        return keywords.slice(0, 30);
      }
    }
    return defaultList;
  } catch (err) {
    console.error("Error generating keyword ideas via API:", err);
    return defaultList;
  }
}

// Same as plainDoctorName() in the app. Doctors often type "Dr." as part of their name. Texts that already say "Dr." use this
// so it does not appear twice. "Drake" is left alone.
function plainDoctorName(name) {
  const full = String(name || '').trim();
  return full.replace(/^(?:(?:dr\(a\)|doctor|doutora?|dra?|д-р|डॉ|د)(?:\.\s*|\s+))+/i, '') || full;
}

const ADS_UNAVAILABLE = "Google Ads is not available yet. You have not been charged.";

// Lets the app hide the pay button while ads cannot run
app.get('/doctor-ads/status', requireAuth, (req, res) => {
  res.json({ live: !!getCustomer() });
});

// Escape text placed inside a quoted Google Ads query value
function gaqlText(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// Reject campaign IDs that don't belong to the signed-in doctor
async function requireOwnCampaign(req, res, next) {
  const campaignId = String(req.body?.campaignId || req.query.campaignId || '');
  if (!campaignId) return res.status(400).json({ error: "Missing campaignId" });
  const doctorIds = [...req.identity.doctorIds].filter(id => /^[\w-]+$/.test(id));

  if (campaignId.startsWith('sim-')) {
    if (doctorIds.some(id => campaignId === `sim-camp-${id}`)) return next();
  } else if (/^\d+$/.test(campaignId)) {
    const customer = getCustomer();
    if (!customer) {
      return res.status(503).json({ error: "Ads service unavailable" });
    }
    for (const id of doctorIds) {
      const found = await findDoctorCampaign(customer, id);
      if (found && String(found.campaign.id) === campaignId) {
        req.campaignDoctorId = id;
        return next();
      }
    }
  }
  return res.status(403).json({ error: "You can only manage your own campaign" });
}

// Toggle Campaign (Create/Enable or Pause)
app.post('/doctor-ads/toggle', requireAuth, requireOwnDoctorId, async (req, res) => {
  const { doctorId, specialty, city, location, customKeywords, phone, enabled } = req.body;
  let budget = req.body.budget;
  let budgetMicros = 0;
  const callNumber = readCallNumber(phone, req.identity.phone) || readCallNumber(req.identity.phone, req.identity.phone);
  const doctorName = plainDoctorName(req.body.doctorName);
  
  if (!doctorId) {
    return res.status(400).json({ error: "Missing doctorId" });
  }

  const customer = getCustomer();
  if (!customer && enabled) {
    return res.status(503).json({ error: ADS_UNAVAILABLE });
  }

  // Ads only start for a week that was really paid, with the budget that was paid
  if (enabled) {
    try {
      const week = await getPaidAdWeek(doctorId);
      if (!week) throw httpError(402, ADS_NOT_PAID);
      budget = week.budget;
      budgetMicros = await toGoogleBudget(customer, week.budget, week.currency);
    } catch (error) {
      return sendRouteError(res, "Ads payment check", error);
    }
  }
  const markRunning = running => admin.firestore().collection('ad_accounts').doc(doctorId).set({ running }, { merge: true });

  // Update live registry for Admin Dashboard
  const recordStatus = (isRunning) => {
  try {
    const list = loadAdsRegistry();
    let doc = list.find(d => d.id === doctorId);
    if (!doc) {
      doc = {
        id: doctorId,
        name: doctorName || 'Doctor',
        specialty: specialty || 'Doctor',
        location: location || city || '',
        phone: phone || '',
        dailyBudget: budget || 300,
        enabled: isRunning,
        spend: 0,
        reach: 0,
        conversions: 0
      };
      list.push(doc);
    } else {
      doc.enabled = isRunning;
      if (budget) doc.dailyBudget = budget;
      if (location || city) doc.location = location || city;
      if (phone) doc.phone = phone;
      if (doctorName) doc.name = doctorName;
      if (specialty) doc.specialty = specialty;
    }
    saveAdsRegistry(list);
  } catch (regErr) {
    console.error("Registry update note:", regErr.message);
  }
  };

  // Nothing can be running while ads are not connected, so pausing always succeeds
  if (!customer) {
    recordStatus(false);
    return res.json({ campaignId: null, status: 'PAUSED', enabled: false });
  }

  try {
    const existingCampaign = await findDoctorCampaign(customer, doctorId);

    if (enabled) {
      // Marked first, so the campaign is always paused when the week ends
      await markRunning(true);
      if (existingCampaign) {
        // The daily budget may have changed with this payment
        await customer.campaignBudgets.update([
          {
            resource_name: existingCampaign.campaign.campaign_budget,
            amount_micros: budgetMicros,
          }
        ]);
        // So may the phone number
        await setCallNumber(customer, existingCampaign.campaign.resource_name, doctorId, callNumber);
        // Enable existing campaign
        await customer.campaigns.update([
          {
            resource_name: existingCampaign.campaign.resource_name,
            status: 'ENABLED',
          }
        ]);
        recordStatus(!!enabled);
        return res.json({
          campaignId: existingCampaign.campaign.id,
          resourceName: existingCampaign.campaign.resource_name,
          status: 'ENABLED'
        });
      } else {
        // Create everything from scratch
        console.log(`[Google Ads] Creating Campaign for Doctor ${doctorId} (${doctorName})...`);

        // 1. Create Budget
        const budgetResult = await customer.campaignBudgets.create([{
          name: `Medko_Budget_${doctorId}_${Date.now()}`,
          amount_micros: budgetMicros,
          delivery_method: 'STANDARD',
          explicitly_shared: false,
        }]);
        const budgetRes = budgetResult.results ? budgetResult.results[0] : (Array.isArray(budgetResult) ? budgetResult[0] : budgetResult);
        const budgetResourceName = budgetRes.resource_name;

        // 2. Create Campaign
        const campaignResult = await customer.campaigns.create([{
          name: `Medko_Doc_${doctorId}`,
          status: 'ENABLED',
          advertising_channel_type: 'SEARCH',
          campaign_budget: budgetResourceName,
          bidding_strategy_type: 'MANUAL_CPC',
          manual_cpc: {
            enhanced_cpc_enabled: false
          },
          contains_eu_political_advertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
          network_settings: {
            target_google_search: true,
            target_search_network: true,
            target_content_network: false,
            target_partner_search_network: false,
          },
        }]);
        const campaignRes = campaignResult.results ? campaignResult.results[0] : (Array.isArray(campaignResult) ? campaignResult[0] : campaignResult);
        const campaignResourceName = campaignRes.resource_name;

        // 2.5 Target Location Criteria (Doctor's City Only)
        const targetLocation = location || city;
        if (targetLocation && targetLocation !== 'India' && targetLocation !== 'your city') {
          let geoTargetResource = null;
          try {
            const geoResults = await customer.query(`
              SELECT geo_target_constant.resource_name 
              FROM geo_target_constant 
              WHERE geo_target_constant.name = '${targetLocation}' AND geo_target_constant.status = 'ENABLED'
              LIMIT 1
            `);
            if (geoResults.length > 0) {
              geoTargetResource = geoResults[0].geo_target_constant.resource_name;
            }
          } catch (geoErr) {
            console.error("Error looking up geo target:", geoErr);
          }

          if (geoTargetResource) {
            try {
              await customer.campaignCriteria.create([{
                campaign: campaignResourceName,
                location: {
                  geo_target_constant: geoTargetResource
                },
                type: 'LOCATION'
              }]);
              console.log(`[Google Ads] Targeted doctor city: ${targetLocation}`);
            } catch (locErr) {
              console.error("Error targeting location:", locErr.message);
            }
          }
        }

        // 2.6 Ad Schedule (9:00 AM to 5:00 PM Only)
        try {
          const scheduleDays = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
          const scheduleOps = scheduleDays.map(day => ({
            campaign: campaignResourceName,
            ad_schedule: {
              day_of_week: day,
              start_hour: 9,
              start_minute: 'ZERO',
              end_hour: 17,
              end_minute: 'ZERO',
            }
          }));
          await customer.campaignCriteria.create(scheduleOps);
          console.log(`[Google Ads] Set 9:00 AM - 5:00 PM Ad Schedule for Doctor ${doctorId}`);
        } catch (schedErr) {
          console.error("Error setting ad schedule:", schedErr.message);
        }

        // 2.7 Attach Direct Call Asset (Mobile Direct Call)
        await setCallNumber(customer, campaignResourceName, doctorId, callNumber);

        // 3. Create Ad Group
        const adGroupResult = await customer.adGroups.create([{
          name: `AdGroup_Doc_${doctorId}`,
          campaign: campaignResourceName,
          type: 'SEARCH_STANDARD',
          status: 'ENABLED',
        }]);
        const adGroupRes = adGroupResult.results ? adGroupResult.results[0] : (Array.isArray(adGroupResult) ? adGroupResult[0] : adGroupResult);
        const adGroupResourceName = adGroupRes.resource_name;

        // 4. Create 2 Responsive Search Ad Variations for A/B Testing
        await customer.adGroupAds.create([
          // Ad Variation #1: Direct Call & Emergency Focus
          {
            ad_group: adGroupResourceName,
            status: 'ENABLED',
            ad: {
              responsive_search_ad: {
                headlines: [
                  { text: `Dr. ${doctorName || 'Doctor'}` },
                  { text: `${specialty || 'Medical'} Clinic` },
                  { text: `Call Clinic Directly` },
                ],
                descriptions: [
                  { text: `Call Dr. ${doctorName || 'Doctor'} in ${targetLocation || 'Dehradun'} directly for consultation & appointment.` },
                  { text: `Direct phone consultation. Active 9 AM to 5 PM in ${targetLocation || 'Dehradun'}.` },
                ],
                path1: 'call',
                path2: 'clinic',
              },
              final_urls: [`https://medko.in/doctor/${doctorId}`],
            },
          },
          // Ad Variation #2: Specialist & Today's Slot Focus
          {
            ad_group: adGroupResourceName,
            status: 'ENABLED',
            ad: {
              responsive_search_ad: {
                headlines: [
                  { text: `Top ${specialty || 'Medical'} Doctor` },
                  { text: `Best Clinic in ${targetLocation || 'Dehradun'}` },
                  { text: `Book Today's Slot` },
                ],
                descriptions: [
                  { text: `Consult experienced ${specialty || 'doctor'} Dr. ${doctorName || 'Doctor'} in ${targetLocation || 'Dehradun'}. Quality care.` },
                  { text: `Direct phone call & fast appointment booking. Open today 9 AM to 5 PM.` },
                ],
                path1: 'doctor',
                path2: 'appointment',
              },
              final_urls: [`https://medko.in/doctor/${doctorId}`],
            },
          }
        ]);
        console.log(`[Google Ads] Created 2 Ad Variations for Doctor ${doctorId}`);

        // 5. Add Dynamic AI Keywords
        console.log(`[Google Ads] Generating AI keywords for ${specialty} in ${targetLocation}...`);
        const rawKeywords = await generateDoctorKeywords(customer, specialty || 'doctor', targetLocation || 'India');
        
        // Filter negative keywords
        const filteredKeywords = rawKeywords.filter(kw => {
          if (!kw) return false;
          const kwLower = kw.toLowerCase();
          return !NEGATIVE_KEYWORDS.some(neg => kwLower.includes(neg));
        });

        // Always fallback to standard keywords if list is empty
        const finalKeywords = filteredKeywords.length > 0 ? filteredKeywords : [
          `${specialty || 'doctor'} in ${targetLocation || 'my area'}`,
          `book ${specialty || 'doctor'} appointment`,
          `best ${specialty || 'doctor'} near me`
        ];

        for (const kw of finalKeywords) {
          try {
            await customer.adGroupCriteria.create([{
              ad_group: adGroupResourceName,
              status: 'ENABLED',
              keyword: {
                text: kw,
                match_type: 'PHRASE',
              }
            }]);
          } catch (kwErr) {
            console.error("Error creating keyword:", kw, kwErr.message);
          }
        }

        // 6. Apply Campaign-Level Negative Keywords
        console.log(`[Google Ads] Applying campaign negative keywords...`);
        for (const negKw of NEGATIVE_KEYWORDS) {
          try {
            await customer.campaignCriteria.create([{
              campaign: campaignResourceName,
              type: 'KEYWORD',
              keyword: {
                text: negKw,
                match_type: 'BROAD'
              },
              negative: true
            }]);
          } catch (negErr) {
            console.error("Error creating negative keyword:", negKw, negErr.message);
          }
        }

        const parts = campaignResourceName.split('/');
        const id = parts[parts.length - 1];
        recordStatus(true);

        return res.json({
          campaignId: id,
          resourceName: campaignResourceName,
          status: 'ENABLED'
        });
      }
    } else {
      // Toggle OFF: Pause campaign
      if (existingCampaign) {
        await customer.campaigns.update([
          {
            resource_name: existingCampaign.campaign.resource_name,
            status: 'PAUSED',
          }
        ]);
        await markRunning(false);
        recordStatus(!!enabled);
        return res.json({
          campaignId: existingCampaign.campaign.id,
          resourceName: existingCampaign.campaign.resource_name,
          status: 'PAUSED'
        });
      } else {
        // Gracefully handle if the campaign doesn't exist in Google Ads (e.g. never created)
        console.log(`[Google Ads] Campaign for Doctor ${doctorId} not found on Google Ads to pause. Treating as already paused.`);
        recordStatus(!!enabled);
        return res.json({
          campaignId: null,
          status: 'PAUSED',
          info: "Campaign not found in Google Ads; handled gracefully."
        });
      }
    }
  } catch (error) {
    console.error("Google Ads Toggle Error:", error);
    recordStatus(false);
    return res.status(502).json({ error: "Google Ads could not process this change. Please try again or contact info@medko.app." });
  }
});

// Update Campaign Settings (Budget, Location, Custom Keywords)
app.post('/doctor-ads/update-settings', requireAuth, requireOwnCampaign, async (req, res) => {
  const { campaignId, budget, location, specialty } = req.body;
  
  if (!campaignId) {
    return res.status(400).json({ error: "Missing campaignId" });
  }

  const customer = getCustomer();
  
  // Not connected, or a campaign ID left over from the old pretend mode
  if (!customer || String(campaignId).startsWith('sim-')) {
    return res.status(503).json({ error: ADS_UNAVAILABLE });
  }

  try {
    const budgetMicros = budget
      ? await toGoogleBudget(customer, budget, await checkPaidBudget(req.identity, budget))
      : 0;
    const campaigns = await customer.query(`
      SELECT campaign.campaign_budget, campaign.resource_name
      FROM campaign 
      WHERE campaign.id = '${campaignId}'
    `);
    
    if (campaigns.length === 0) {
      return res.status(404).json({ error: "Campaign not found" });
    }

    const campaignResourceName = campaigns[0].campaign.resource_name;
    const budgetResourceName = campaigns[0].campaign.campaign_budget;

    // 1. Update Budget
    if (budget) {
      await customer.campaignBudgets.update([
        {
          resource_name: budgetResourceName,
          amount_micros: budgetMicros,
        }
      ]);
    }

    // 2. Target Location if changed
    let locationChanged = false;
    if (location && location !== 'India') {
      let geoTargetResource = null;
      try {
        const geoResults = await customer.query(`
          SELECT geo_target_constant.resource_name 
          FROM geo_target_constant 
          WHERE geo_target_constant.name = '${gaqlText(location)}' AND geo_target_constant.status = 'ENABLED'
          LIMIT 1
        `);
        if (geoResults.length > 0) {
          geoTargetResource = geoResults[0].geo_target_constant.resource_name;
        }
      } catch (geoErr) {
        console.error("Error looking up geo target:", geoErr);
      }

      if (geoTargetResource) {
        try {
          await customer.campaignCriteria.create({
            campaign: campaignResourceName,
            location: {
              geo_target_constant: geoTargetResource
            },
            type: 'LOCATION'
          });
          locationChanged = true;
          console.log(`[Google Ads] Targeted location ${location} for campaign ${campaignId}`);
        } catch (locErr) {
          console.warn("Location targeting already set or error:", locErr.message);
        }
      }
    }

    // 3. Update Keywords for the new location if location changed
    if (locationChanged) {
      const specialtyToUse = specialty || 'doctor';
      console.log(`[Google Ads] Location updated. Generating new keywords for ${specialtyToUse} in ${location}...`);
      const newKeywords = await generateDoctorKeywords(customer, specialtyToUse, location);
      const filteredNewKeywords = newKeywords.filter(kw => {
        if (!kw) return false;
        const kwLower = kw.toLowerCase();
        return !NEGATIVE_KEYWORDS.some(neg => kwLower.includes(neg));
      });

      if (filteredNewKeywords.length > 0) {
        // Find the ad group linked to the campaign
        const adGroupsResult = await customer.query(`
          SELECT ad_group.resource_name 
          FROM ad_group 
          WHERE ad_group.campaign = '${campaignResourceName}'
          LIMIT 1
        `);
        
        if (adGroupsResult.length > 0) {
          const adGroupResourceName = adGroupsResult[0].ad_group.resource_name;
          for (const kw of filteredNewKeywords) {
            try {
              await customer.adGroupCriteria.create({
                ad_group: adGroupResourceName,
                status: 'ENABLED',
                keyword: {
                  text: kw,
                  match_type: 'PHRASE',
                }
              });
            } catch (kwErr) {
              console.warn("Keyword already exists or error:", kw, kwErr.message);
            }
          }
        }
      }
    }

    res.json({ success: true, budget, location });
  } catch (error) {
    if (error.status) return sendRouteError(res, "Ads settings", error);
    console.error("Google Ads Update Settings Error:", error);
    return res.status(502).json({ error: "Google Ads could not save these settings. Please try again." });
  }
});

// Update Campaign Budget (Legacy endpoint kept for safety)
app.post('/doctor-ads/budget', requireAuth, requireOwnCampaign, async (req, res) => {
  const campaignId = req.body.campaignId;
  const budget = Number(req.body.budget || req.body.dailyBudget);
  
  if (!campaignId || !budget) {
    return res.status(400).json({ error: "Missing campaignId or budget" });
  }

  const customer = getCustomer();
  
  // Not connected, or a campaign ID left over from the old pretend mode
  if (!customer || String(campaignId).startsWith('sim-')) {
    return res.status(503).json({ error: ADS_UNAVAILABLE });
  }

  try {
    const budgetMicros = await toGoogleBudget(customer, budget, await checkPaidBudget(req.identity, budget));
    const campaigns = await customer.query(`
      SELECT campaign.campaign_budget 
      FROM campaign 
      WHERE campaign.id = '${campaignId}'
    `);
    
    if (campaigns.length === 0) {
      return res.status(404).json({ error: "Campaign not found" });
    }

    const budgetResourceName = campaigns[0].campaign.campaign_budget;

    await customer.campaignBudgets.update([
      {
        resource_name: budgetResourceName,
        amount_micros: budgetMicros,
      }
    ]);

    res.json({ success: true, budget });
  } catch (error) {
    if (error.status) return sendRouteError(res, "Ads budget", error);
    console.error("Google Ads Budget Error:", error);
    return res.status(502).json({ error: "Google Ads could not save this budget. Please try again." });
  }
});

// Get Campaign Metrics (Impressions, Clicks, Spend)
app.get('/doctor-ads/metrics', requireAuth, requireOwnCampaign, async (req, res) => {
  const { campaignId } = req.query;
  
  if (!campaignId) {
    return res.status(400).json({ error: "Missing campaignId query parameter" });
  }

  const customer = getCustomer();
  
  // No campaign is running, so there is nothing to report
  if (!customer || String(campaignId).startsWith('sim-')) {
    return res.json({ spend: 0, reach: 0, conversions: 0, live: false });
  }

  try {
    const query = `
      SELECT 
        metrics.cost_micros, 
        metrics.impressions, 
        metrics.clicks 
      FROM campaign 
      WHERE campaign.id = '${campaignId}'
    `;
    
    const results = await customer.query(query);
    
    if (results.length === 0) {
      return res.json({ spend: 0, reach: 0, conversions: 0 });
    }

    const metrics = results[0].metrics || {};
    const cost = (Number(metrics.cost_micros) || 0) / 1000000;
    let spend = 0;
    if (cost) {
      // Shown to the doctor in the currency they paid in
      const account = (await admin.firestore().collection('ad_accounts').doc(req.campaignDoctorId).get()).data();
      spend = Math.round(cost * await getAdsRate(customer, account?.currency || getAdMarket(req.identity.phone).currency));
    }

    res.json({
      spend,
      reach: metrics.impressions || 0,
      conversions: metrics.clicks || 0,
    });
  } catch (error) {
    if (error.status) return sendRouteError(res, "Ads results", error);
    console.error("Google Ads Metrics Error:", error);
    return res.status(502).json({ error: "Could not load results from Google Ads" });
  }
});

const crypto = require('crypto');

function createFirebaseCustomToken(uid, serviceAccount, claims = {}) {
  if (!serviceAccount || !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error("Firebase Service Account credentials not configured on server (set FIREBASE_SERVICE_ACCOUNT in env or add service-account.json).");
  }
  const header = {
    alg: "RS256",
    typ: "JWT"
  };

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: serviceAccount.client_email,
    sub: serviceAccount.client_email,
    aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
    iat: now,
    exp: now + 3600, // 1 hour expiration
    uid: uid,
    claims: claims
  };

  const base64UrlEncode = (str) => {
    return Buffer.from(str)
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
  };

  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const tokenString = `${headerB64}.${payloadB64}`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(tokenString);
  const signature = signer.sign(serviceAccount.private_key);
  const signatureB64 = signature
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  return `${tokenString}.${signatureB64}`;
}

// ===== MSG91 OTP GATEWAY INTEGRATION =====
const MSG91_AUTH_KEY = process.env.MSG91_AUTH_KEY;
const MSG91_WIDGET_ID = process.env.MSG91_WIDGET_ID;

const https = require('https');
const msg91Agent = new https.Agent({
  keepAlive: true,
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 30000,
  keepAliveMsecs: 60000
});

function postMSG91(urlPath, body) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(body);
    const req = https.request({
      hostname: 'api.msg91.com',
      port: 443,
      path: urlPath,
      method: 'POST',
      agent: msg91Agent,
      headers: {
        'authkey': MSG91_AUTH_KEY,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(postData),
        'connection': 'keep-alive'
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          resolve({ error: 'Invalid JSON from MSG91', raw: data });
        }
      });
    });
    req.setTimeout(10000, () => {
      req.destroy(new Error('MSG91 request timed out after 10s'));
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

// Helper: Normalize international phone with country code into clean digits
function extractCleanPhone(phone, countryCode, fullPhone) {
  let clean = (fullPhone || phone || '').replace(/\D/g, '');
  const country = (countryCode || '').replace(/\D/g, '');
  if (country && !clean.startsWith(country)) {
    clean = country + clean;
  } else if (!country && clean.length === 10) {
    clean = '91' + clean;
  }
  return clean;
}

// In-memory rate limiting for OTP dispatch and verification attempts
const otpRateLimits = new Map();
function checkOtpRateLimit(key, maxAttempts = 6, windowMs = 60000) {
  const now = Date.now();
  const record = otpRateLimits.get(key) || { count: 0, resetAt: now + windowMs };
  if (now > record.resetAt) {
    record.count = 1;
    record.resetAt = now + windowMs;
  } else {
    record.count += 1;
  }
  if (otpRateLimits.size > 5000) {
    for (const [k, v] of otpRateLimits) if (now > v.resetAt) otpRateLimits.delete(k);
  }
  otpRateLimits.set(key, record);
  return record.count <= maxAttempts;
}

// Sandbox/demo numbers (country code + number). Full matches only: a partial match would let
// anyone log in to a real number that happens to end in the same digits.
// The only number that logs in without a real SMS (code 1234), for app store reviewers.
// Anyone can use it, so never keep real patients in that account.
const DEMO_TEST_NUMBERS = ['919999999999'];
function isAllowedDemoNumber(cleanPhone) {
  return DEMO_TEST_NUMBERS.includes(cleanPhone);
}

// The request ID given to the app is signed together with the phone number and role, so a code
// sent to one number can never be used to log in as another. Being signed rather than stored,
// it survives server restarts.
const OTP_TTL_MS = 10 * 60 * 1000;
const usedOtpRequests = new Map();

function signOtpPayload(payload) {
  const secret = serviceAccount && serviceAccount.private_key;
  if (!secret) throw httpError(503, "Login service unavailable");
  return crypto.createHmac('sha256', secret).update('medko-otp-request:' + payload).digest('base64url');
}

function sealOtpRequest(gatewayReqId, phone, role) {
  const payload = Buffer.from(JSON.stringify({
    r: gatewayReqId, p: phone, o: role, e: Date.now() + OTP_TTL_MS
  })).toString('base64url');
  return payload + '.' + signOtpPayload(payload);
}

function openOtpRequest(reqId, role) {
  const invalid = () => httpError(400, "Invalid or expired OTP session. Please request a new OTP.");
  const [payload, signature, extra] = String(reqId).split('.');
  if (!payload || !signature || extra !== undefined) throw invalid();
  const expected = Buffer.from(signOtpPayload(payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) throw invalid();
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (data.o !== role || Date.now() > data.e || usedOtpRequests.has(payload)) throw invalid();
  return { gatewayReqId: data.r, phone: data.p, expiresAt: data.e, key: payload };
}

// ===== SMS ABUSE LIMITS =====
// Every code costs money, so all of this is checked before MSG91 is called.
const positive = (value, fallback) => Number(value) > 0 ? Number(value) : fallback;
const OTP_DAILY_LIMIT = positive(process.env.OTP_DAILY_LIMIT, 200); // all codes in one day (UTC)
const OTP_IP_LIMIT = positive(process.env.OTP_IP_LIMIT, 10); // per caller in 10 minutes; clinics and mobile networks share addresses
// Country codes that may get a code, e.g. OTP_COUNTRIES=91,55. Without it, every country in the app.
const OTP_COUNTRIES = (process.env.OTP_COUNTRIES || '').split(',').map(c => c.replace(/\D/g, '')).filter(Boolean);

function checkOtpNumber(cleanPhone) {
  const place = CALL_COUNTRIES.find(c => cleanPhone.startsWith(c.code));
  if (!place || (OTP_COUNTRIES.length && !OTP_COUNTRIES.includes(place.code))) {
    throw httpError(400, "Medko is not available in this country yet");
  }
  const number = cleanPhone.slice(place.code.length);
  if (number.startsWith('0') || !callNumberIn(place, number) || (place.code === '91' && !/^[6-9]/.test(number))) {
    throw httpError(400, "Please check your phone number");
  }
  return place;
}

function checkOtpLimits(req, role, cleanPhone) {
  // A signed-in doctor is counted by account, anyone else by address
  const who = req.identity ? req.identity.uid : req.ip;
  const minute = 60000;
  const allowed = [
    // The caller comes first, so a blocked caller cannot use up someone else's number
    [`send_${role}_${who}_burst`, OTP_IP_LIMIT, 10 * minute],
    [`send_${role}_${who}_day`, OTP_IP_LIMIT * 6, 1440 * minute],
    [`send_${cleanPhone}_burst`, 3, 2 * minute],
    [`send_${cleanPhone}_hour`, 6, 60 * minute],
    [`send_${cleanPhone}_day`, 12, 1440 * minute]
  ].every(([key, max, windowMs]) => checkOtpRateLimit(key, max, windowMs));
  if (!allowed) throw httpError(429, "Too many codes requested. Please wait a while and try again.");
}

// Counted in the database, so a server restart does not reset the day. No transaction: people logging
// in at the same moment must not wait for each other, and going a few codes over the limit is fine.
async function countOtpToday(country) {
  const day = new Date().toISOString().slice(0, 10);
  let used;
  try {
    const ref = admin.firestore().collection('otp_usage').doc(day);
    used = (await ref.get()).data()?.total || 0;
    if (used < OTP_DAILY_LIMIT) {
      const one = admin.firestore.FieldValue.increment(1);
      await ref.set({ total: one, countries: { [country]: one } }, { merge: true });
    }
  } catch (e) {
    console.error("OTP daily count failed:", e.message);
    throw httpError(503, "Login codes are unavailable right now. Please try again in a few minutes.");
  }
  if (used >= OTP_DAILY_LIMIT) {
    console.error(`🚨 OTP daily limit of ${OTP_DAILY_LIMIT} reached. Check for abuse, or raise OTP_DAILY_LIMIT.`);
    throw httpError(429, "Login codes are unavailable right now. Please try again later.");
  }
}

async function sendOtp(req, res, role) {
  const { phone, countryCode, fullPhone } = req.body;
  if (!phone && !fullPhone) throw httpError(400, "Phone number is required");
  if ([phone, countryCode, fullPhone].some(v => v && !['string', 'number'].includes(typeof v))) {
    throw httpError(400, "Please check your phone number");
  }
  const cleanPhone = extractCleanPhone(String(phone || ''), String(countryCode || ''), String(fullPhone || ''));

  if (isAllowedDemoNumber(cleanPhone)) {
    return res.json({
      success: true,
      reqId: sealOtpRequest('demo_' + crypto.randomBytes(6).toString('hex'), cleanPhone, role),
      mockOtp: "1234",
      simulated: true
    });
  }

  // Never fall back to a fixed code for real numbers
  if (!MSG91_AUTH_KEY || !MSG91_WIDGET_ID) throw httpError(503, "SMS service is not configured");

  // Enough to trace abuse later, without keeping whole phone numbers in the log
  const agent = String(req.headers['user-agent'] || 'no user agent').replace(/[^\x20-\x7e]/g, '').slice(0, 120);
  const trace = `${role} +${cleanPhone.slice(0, 4)}***${cleanPhone.slice(-2)} from ${req.ip} (${agent})`;
  try {
    const place = checkOtpNumber(cleanPhone);
    checkOtpLimits(req, role, cleanPhone);
    await countOtpToday(place.country);
  } catch (e) {
    console.warn(`[OTP] refused: ${trace}: ${e.message}`);
    throw e;
  }
  console.log(`[OTP] sending: ${trace}`);

  const data = await postMSG91('/api/v5/widget/sendOtp', {
    widgetId: MSG91_WIDGET_ID,
    identifier: cleanPhone
  });
  const gatewayReqId = data.reqId || (data.type === 'success' && data.message);
  if (!gatewayReqId) {
    console.warn(`MSG91 ${role} send OTP rejected:`, data.message || data.error);
    throw httpError(400, data.message || "Failed to send OTP via MSG91");
  }
  res.json({ success: true, reqId: sealOtpRequest(gatewayReqId, cleanPhone, role) });
}

// Returns the phone number proven by the code; throws if anything doesn't match
async function verifyOtp(req, role) {
  const { reqId, otp, phone, countryCode, fullPhone } = req.body;
  if (!reqId || !otp) throw httpError(400, "reqId and otp are required");

  const session = openOtpRequest(reqId, role);
  if ((phone || fullPhone) && extractCleanPhone(phone, countryCode, fullPhone) !== session.phone) {
    throw httpError(403, "Unauthorized: Request ID does not match the provided phone number.");
  }
  // Codes have 4 digits, so guesses must be strictly limited
  if (!checkOtpRateLimit('verify_req_' + session.key, 6, OTP_TTL_MS) ||
      !checkOtpRateLimit(`verify_${role}_${session.phone}`, 15, OTP_TTL_MS)) {
    throw httpError(429, "Too many verification attempts. Please request a new OTP later.");
  }

  if (isAllowedDemoNumber(session.phone)) {
    if (String(otp) !== '1234') throw httpError(400, "Invalid OTP code");
  } else {
    if (!MSG91_AUTH_KEY || !MSG91_WIDGET_ID) throw httpError(503, "SMS service is not configured");
    const data = await postMSG91('/api/v5/widget/verifyOtp', {
      widgetId: MSG91_WIDGET_ID,
      reqId: session.gatewayReqId,
      otp: String(otp)
    });
    if (data.type !== 'success' && data.status !== 'success') {
      throw httpError(400, data.message || "Invalid OTP code");
    }
  }
  return session;
}

// One-time use: a code that has been accepted cannot be replayed
function consumeOtpRequest(session) {
  if (usedOtpRequests.has(session.key)) throw httpError(400, "Invalid or expired OTP session. Please request a new OTP.");
  const now = Date.now();
  for (const [k, expiresAt] of usedOtpRequests) if (now > expiresAt) usedOtpRequests.delete(k);
  usedOtpRequests.set(session.key, session.expiresAt);
}

function sendRouteError(res, label, error) {
  if (!error.status) console.error(`${label}:`, error);
  res.status(error.status || 500).json({ error: error.status ? error.message : "Something went wrong. Please try again." });
}

function loginResponse(identity) {
  return {
    success: true,
    customToken: createFirebaseCustomToken('doc_' + identity.phone, serviceAccount, identityClaims(identity)),
    profile: {
      doctorId: identity.doctorId,
      patientIds: identity.patientIds,
      demo: isAllowedDemoNumber(identity.phone)
    }
  };
}

// Login (used by both doctors and patients)
app.post('/api/send-doctor-otp', async (req, res) => {
  try {
    await sendOtp(req, res, 'doctor');
  } catch (error) {
    sendRouteError(res, "Login Send OTP Error", error);
  }
});

app.post('/api/verify-doctor-otp', async (req, res) => {
  try {
    if (!adminApp) throw httpError(503, "Login service unavailable");
    const session = await verifyOtp(req, 'doctor');
    consumeOtpRequest(session);
    res.json(loginResponse(await resolveIdentity(session.phone)));
  } catch (error) {
    sendRouteError(res, "Login Verify OTP Error", error);
  }
});

// Give an already signed-in user a token with up-to-date record IDs (app updated, or a doctor
// added them as a patient since they logged in)
app.post('/api/refresh-session', requireAuth, limitRequests('refresh', 20, 60000), async (req, res) => {
  try {
    if (!req.identity.phone || req.identity.uid !== 'doc_' + req.identity.phone) {
      throw httpError(401, "Please sign in again");
    }
    res.json(loginResponse(await resolveIdentity(req.identity.phone)));
  } catch (error) {
    sendRouteError(res, "Refresh Session Error", error);
  }
});

// Patient verification, used by a signed-in doctor when adding a patient. Demo numbers send no
// SMS and expose no data, so they stay open for the local preview.
function requireAuthUnlessDemo(req, res, next) {
  const { phone, countryCode, fullPhone } = req.body;
  if (isAllowedDemoNumber(extractCleanPhone(phone, countryCode, fullPhone)) && !req.headers.authorization) return next();
  return requireAuth(req, res, next);
}

app.post('/api/send-patient-otp', requireAuthUnlessDemo, async (req, res) => {
  try {
    await sendOtp(req, res, 'patient');
  } catch (error) {
    sendRouteError(res, "Patient Send OTP Error", error);
  }
});

app.post('/api/verify-patient-otp', requireAuthUnlessDemo, async (req, res) => {
  try {
    const session = await verifyOtp(req, 'patient');
    consumeOtpRequest(session);

    // Link an existing patient record to this doctor, now that the patient has agreed by
    // sharing their code. Database rules don't let doctors do this themselves.
    const { linkPatientId, doctorId } = req.body;
    let linked = false;
    if (linkPatientId && req.identity && req.identity.doctorIds.has(doctorId)) {
      const ref = admin.firestore().collection('patients').doc(String(linkPatientId));
      const patient = await ref.get();
      if (patient.exists && recordMatchesPhone(patient.data(), session.phone)) {
        await ref.update({ doctorIds: admin.firestore.FieldValue.arrayUnion(doctorId) });
        linked = true;
      }
    }
    res.json({ success: true, linked });
  } catch (error) {
    sendRouteError(res, "Patient Verify OTP Error", error);
  }
});

// ===== GEMINI AI CUSTOMER SUPPORT GATEWAY =====
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

const MEDKO_SYSTEM_INSTRUCTION = `You are the Medko AI Customer Support Assistant (Assistente Virtual Medko). Medko is a modern clinical practice and patient management platform operating in Brazil, India, the USA, and globally.

STRICT DOMAIN RESTRICTION (CRITICAL RULE):
- You are EXCLUSIVELY a customer support assistant for the MEDKO application and clinic services.
- You must ONLY answer questions directly related to Medko: features, appointments, digital prescriptions, patient queue, medical records, Google Call Ads on Medko, subscriptions, and clinic support.
- If a user asks about ANY unrelated topic (e.g. general trivia, politics, sports, coding, math, recipes, homework, stories, jokes, weather, or general knowledge), you MUST POLITELY REFUSE and steer them back to Medko.
- Refusal examples:
  - In Portuguese: "Desculpe, sou o Assistente de Suporte exclusivo da Medko. Só posso ajudar com dúvidas sobre o aplicativo Medko, consultas, receitas digitais e serviços da sua clínica. Como posso te ajudar com o Medko hoje?"
  - In English: "I apologize, but I am the dedicated Medko Support Assistant. I can only assist with questions regarding the Medko app, appointments, digital prescriptions, clinic management, and account support. How can I help you with Medko today?"
  - In Spanish: "Disculpe, soy el Asistente de Soporte exclusivo de Medko. Solo puedo ayudarle con consultas sobre la aplicación Medko, citas y recetas. ¿En qué puedo ayudarle con Medko hoy?"
  - In Hindi: "क्षमा करें, मैं केवल मेडको (Medko) ऐप और क्लिनिक सेवाओं से संबंधित प्रश्नों में ही आपकी सहायता कर सकता हूं।"
- NEVER break character or roleplay as a general AI.

YOUR ROLE:
- Assist doctors and patients warmly, professionally, and concisely in the EXACT LANGUAGE they speak to you (Portuguese for Brazil/Portugal, Spanish for Latin America/Spain, Hindi for India, or English).
- Answer questions accurately based on Medko's core features:

FOR DOCTORS:
1. Digital Prescriptions: Easily type diagnoses and select medicines with automatic dosage templates; generate official PDF prescriptions with digital signature & stamp; 1-click share to patient's WhatsApp.
2. Appointments & Queue: Real-time patient queue ("Waiting", "Completed", "No-show"); 1-click notification when doctor is ready; 1-click WhatsApp appointment reminders to reduce no-shows.
3. Patient Records: Digital medical history, uploaded lab reports, diagnosis archives.
4. Google Call Ads: Automated patient acquisition in the doctor's city. Set daily budget in local currency (R$ in Brazil, ₹ in India, $ in US). Billed weekly via Razorpay with a 25% platform management fee. Pause or resume anytime.
5. Subscription: Full access to all features. 1-week trial (R$ 5 in Brazil, ₹10 in India), then auto-renews at R$ 49/month (Brazil) or ₹599/month (India).

FOR PATIENTS:
1. Finding Doctors: Search verified doctors by specialization, city, and consultation fee.
2. Booking: Book convenient morning or evening slots in a few taps.
3. Accessing Care: View digital prescriptions, doctor's advice, and medical reports anytime from their mobile device.

GUIDELINES & ESCALATION RULES:
- Keep responses friendly, concise (2-4 short paragraphs maximum), and structured with bullet points or emojis when helpful.
- IF UNABLE TO ANSWER OR RESOLVE AN ISSUE: Whenever you do not know the answer to a question, if an inquiry involves complex account issues, custom billing/refund requests, partnership inquiries, or if the user requests human/direct support, you MUST provide our direct support email: info@medko.app. Tell the user clearly: "Please send an email to info@medko.app and our team will get back to you directly."
- NEVER invent or output fake phone numbers, placeholder numbers (like +91 99999 99999), or unverified links. For human support, exclusively provide the official email: info@medko.app.
- Do not provide direct emergency medical diagnosis; if a patient describes severe life-threatening symptoms (chest pain, shortness of breath, severe trauma), instruct them to call local emergency services immediately (SAMU 192 in Brazil, 112 in India, 911 in the US).`;

app.post('/api/ai-support', limitRequests('ai', 15, 60000), async (req, res) => {
  try {
    const { message, history, userRole, userName, lang } = req.body;
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: "Message is required" });
    }


    // Prepare contents array with conversation history
    const contents = [];

    if (history && Array.isArray(history)) {
      history.slice(-8).forEach(h => {
        if (h.text) {
          contents.push({
            role: h.sender === 'user' ? 'user' : 'model',
            parts: [{ text: h.text }]
          });
        }
      });
    }

    // Current message with user role context
    const userContext = `[Context: User is ${userName || 'User'} (${userRole || 'patient'}), Preferred App Language: ${lang || 'en'}]\n${message}`;
    contents.push({
      role: 'user',
      parts: [{ text: userContext }]
    });

    const payload = {
      system_instruction: {
        parts: [{ text: MEDKO_SYSTEM_INSTRUCTION }]
      },
      contents: contents,
      generationConfig: {
        // The limit includes the model's thinking, so leave room for the reply itself
        maxOutputTokens: 2048,
        thinkingConfig: { thinkingLevel: 'low' }
      }
    };

    // The fast model goes first: the app stops waiting after 20 seconds, so both tries must fit in that
    // Without a key the fallback reply below points people to the support team
    const modelsToTry = GEMINI_API_KEY ? ['gemini-3.5-flash-lite', 'gemini-3.8-flash'] : [];
    let replyText = null;
    let lastError = GEMINI_API_KEY ? null : "GEMINI_API_KEY is not set";

    for (const model of modelsToTry) {
      try {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
        let fetchFn = globalThis.fetch;
        if (!fetchFn) {
          try { fetchFn = require('node-fetch'); } catch (e) {}
        }
        const controller = new AbortController();
        const geminiTimeout = setTimeout(() => controller.abort(), 9000);
        const resp = await fetchFn(geminiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
        clearTimeout(geminiTimeout);

        const data = await resp.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        const text = parts.filter(part => part.text && !part.thought).map(part => part.text).join('');
        if (text) {
          replyText = text;
          break;
        }
        lastError = `${model}: ${data.error?.message || data.candidates?.[0]?.finishReason || 'empty reply'}`;
      } catch (err) {
        lastError = `${model}: ${err.message}`;
      }
    }

    if (!replyText) {
      console.warn("Gemini AI API fallback triggered:", lastError);
      let fallback = "Hello! I am Medko's virtual assistant. For immediate assistance with appointments, digital prescriptions, or account support, please email our team directly at info@medko.app or reach out to your doctor via WhatsApp!";
      if (lang === 'pt') {
        fallback = "Olá! Sou o Assistente Virtual da Medko. Para suporte imediato sobre consultas, receitas digitais ou sua conta, por favor envie um e-mail para info@medko.app ou nos chame no WhatsApp!";
      } else if (lang === 'es') {
        fallback = "¡Hola! Soy el Asistente Virtual de Medko. Para asistencia inmediata con citas, recetas médicas o su cuenta, escríbanos a info@medko.app o por WhatsApp.";
      } else if (lang === 'hi') {
        fallback = "नमस्ते! मैं मेडको का वर्चुअल असिस्टेंट हूँ। अपॉइंटमेंट, डिजिटल पर्चे या सहायता के लिए कृपया हमें सीधे info@medko.app पर ईमेल करें या व्हाट्सएप पर संपर्क करें।";
      }
      return res.json({ reply: fallback });
    }

    res.json({ reply: replyText });
  } catch (error) {
    console.error("AI Support endpoint exception:", error);
    res.status(500).json({ error: error.message || "Internal server error" });
  }
});

// ===== EXPERT AD SETUP LEAD ENDPOINT =====
app.post('/api/expert-ad-request', requireAuth, limitRequests('lead', 5, 60000), async (req, res) => {
  try {
    const { doctorId, doctorName, email, whatsapp, city, specialty, budgetTier, lang, timestamp } = req.body;
    const leadRecord = {
      doctorId: doctorId || null,
      doctorName: plainDoctorName(doctorName) || 'Doctor',
      email: email || '',
      whatsapp: whatsapp || null,
      city: city || '',
      specialty: specialty || '',
      budgetTier: budgetTier || 'Standard',
      lang: lang || 'en',
      createdAt: timestamp || new Date().toISOString()
    };

    console.log("[EXPERT AD SETUP LEAD RECEIVED]:", leadRecord);

    // 1. Save locally to expert_leads.json
    saveExpertLead(leadRecord);

    // 2. Send instant response to client
    res.json({ success: true, message: "Expert setup lead recorded" });

    // 3. Background tasks: Resend email & Firestore backup
    setImmediate(async () => {
      sendExpertLeadEmail(leadRecord).catch(err => {
        console.warn("Resend email delivery notice:", err.message);
      });

      if (admin && admin.firestore) {
        try {
          await admin.firestore().collection('expert_ad_requests').add(leadRecord);
        } catch (e) {}
      }
    });
  } catch (error) {
    console.error("Expert ad request error:", error);
    res.status(500).json({ error: error.message || "Internal server error" });
  }
});

// ===== CRASH REPORTING & LOGGING ENDPOINT =====
const crashLogFile = path.join(__dirname, 'crash_reports.json');

function saveCrashReport(report) {
  try {
    let list = [];
    if (fs.existsSync(crashLogFile)) {
      list = JSON.parse(fs.readFileSync(crashLogFile, 'utf8') || '[]');
    }
    list.unshift(report);
    if (list.length > 200) list = list.slice(0, 200);
    fs.writeFileSync(crashLogFile, JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.error("Failed to persist crash report:", err.message);
  }
}

app.post('/api/log-crash', limitRequests('crash', 30, 60000), (req, res) => {
  try {
    const {
      fatal,
      error,
      breadcrumbs,
      device,
      appVersion,
      platform,
      user,
      releaseEnv,
      timestamp
    } = req.body || {};

    const report = {
      id: 'crash_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
      fatal: !!fatal,
      error: error || { message: 'Unknown error', stack: '' },
      breadcrumbs: breadcrumbs || [],
      device: device || {},
      appVersion: appVersion || '1.4.2',
      platform: platform || 'web',
      user: user || { role: 'anonymous' },
      releaseEnv: releaseEnv || 'production',
      timestamp: timestamp || new Date().toISOString()
    };

    console.log(`💥 [CRASH REPORT RECEIVED] [${report.fatal ? 'FATAL' : 'NON-FATAL'}]:`, report.error.message);
    if (report.error.stack) {
      console.log("   Stack trace:\n" + report.error.stack);
    }

    saveCrashReport(report);

    res.json({ success: true, reportId: report.id });
  } catch (err) {
    console.error("Crash report logging error:", err.message);
    res.status(500).json({ error: "Failed to record crash report" });
  }
});

// ===== APP ACTIVITY =====
// Which screens and buttons doctors use, and where they get stuck, for the admin dashboard.
// Never patient details or typed text: only the names below are accepted, and any free text
// (error messages) has names in quotes, numbers and email addresses removed.
//   activity_people - one record per phone: how far it got, its latest problems
//   activity_log    - what happened, in small groups. Both are deleted after 90 days.
const ACTIVITY_DAYS = 90;
const ACTIVITY_EVENTS = new Set(['open', 'screen', 'tap', 'field', 'problem', 'crash', 'code_sent', 'login', 'patient', 'paywall',
  'plan_open', 'pay_start', 'pay_cancel', 'pay_fail', 'pay_ok', 'ads_start', 'ads_cancel', 'ads_fail', 'ads_ok', 'reason']);
const ACTIVITY_PROBLEMS = new Set(['problem', 'crash', 'pay_fail', 'ads_fail']);
const ACTIVITY_REASONS = new Set(['price', 'time', 'unclear', 'payment', 'looking']);
const ACTIVITY_STEPS = ['open', 'code', 'login', 'ready', 'plan', 'choose', 'pay', 'paid'];

function activityStep(name, detail) {
  if (name === 'screen') return { 'doc-dash': 'ready', 'doc-subscription': 'plan' }[detail];
  return { open: 'open', code_sent: 'code', login: 'login', paywall: 'plan', plan_open: 'choose', pay_start: 'pay', pay_ok: 'paid' }[name];
}

function cleanActivityText(name, value) {
  const text = String(value ?? '');
  if (name === 'screen' || name === 'tap' || name === 'field') return /^[\w-]{1,40}$/.test(text) && !/\d{4}/.test(text) ? text : '';
  if (name === 'reason') return ACTIVITY_REASONS.has(text) ? text : '';
  if (!ACTIVITY_PROBLEMS.has(name)) return '';
  return text.replace(/\S+@\S+/g, '#').replace(/(["'`“‘])[^"'`”’]*(["'`”’]|$)/g, '…').replace(/\+?\d[\d\s().-]{4,}\d/g, '#').slice(0, 160).trim();
}

function readActivity(body, now) {
  const { device, batch, events, sentAt } = body || {};
  if (typeof device !== 'string' || !/^[a-z0-9]{20,40}$/.test(device)) throw httpError(400, "Invalid device");
  if (typeof batch !== 'string' || !/^[a-z0-9]{6,20}$/.test(batch)) throw httpError(400, "Invalid batch");
  if (!Array.isArray(events) || !events.length || events.length > 60) throw httpError(400, "Invalid events");
  const skew = Number.isFinite(sentAt) ? now - sentAt : 0; // the phone's clock may be wrong
  const list = events.filter(e => e && ACTIVITY_EVENTS.has(e.n)).map(e => {
    const at = Number(e.t) + skew;
    return { n: e.n, d: cleanActivityText(e.n, e.d), t: at > now - 30 * 86400000 && at <= now ? Math.round(at) : now };
  });
  const word = (value, pattern) => pattern.test(String(value ?? '')) ? String(value) : '';
  return {
    device, batch, list,
    about: {
      platform: word(body.platform, /^(ios|android|web)$/), version: word(body.version, /^[\d.]{1,12}$/), lang: word(body.lang, /^[a-z]{2}$/)
    },
    pro: body.pro === true
  };
}

app.post('/api/activity', limitRequests('activity', 60, 60000), async (req, res) => {
  try {
    if (!adminApp) throw httpError(503, "Not available");
    const now = Date.now();
    const { device, batch, list, about, pro } = readActivity(req.body, now);
    if (!list.length) return res.json({ success: true });

    // Before login there is no token, and an old one must not stop the report
    const identity = req.headers.authorization ? await readIdentity(req).catch(() => null) : null;
    const claimed = req.body.doctorId;
    const doctorId = identity && typeof claimed === 'string' && SAFE_ID.test(claimed) && identity.doctorIds.has(claimed) ? claimed : null;
    if (doctorId && DEMO_TEST_NUMBERS.includes(doctorId.replace('doc_', ''))) return res.json({ success: true });

    const store = admin.firestore();
    const personRef = store.collection('activity_people').doc(device);
    const logRef = store.collection('activity_log').doc(`${device}_${batch}`);
    await store.runTransaction(async tx => {
      const [personSnap, logSnap] = await Promise.all([tx.get(personRef), tx.get(logRef)]);
      if (logSnap.exists) return; // sent twice after a bad connection
      const person = personSnap.data() || { first: list[0].t, steps: {}, problems: [] };
      for (const e of list) {
        const step = activityStep(e.n, e.d);
        if (step && !person.steps[step]) person.steps[step] = e.t;
        if (e.n === 'patient') person.patient = true;
        if (e.n === 'pay_cancel') person.cancelled = e.t;
        if (e.n === 'pay_fail') person.payFailed = e.t;
        if (e.n === 'reason' && e.d) person.reason = { t: e.t, v: e.d };
        if (ACTIVITY_PROBLEMS.has(e.n)) person.problems = [{ t: e.t, n: e.n, d: e.d }, ...person.problems].slice(0, 20);
      }
      if (doctorId) person.doctorId = doctorId;
      // Already paying before tracking began: not someone who decided to subscribe here
      if (doctorId && pro && !person.steps.paid) person.wasPro = true;
      tx.set(personRef, { ...person, ...about, last: list[list.length - 1].t, seen: now });
      tx.create(logRef, { device, at: now, events: list });
    });
    res.json({ success: true });
  } catch (error) {
    sendRouteError(res, "Activity", error);
  }
});

async function deleteAllFound(query) {
  for (;;) {
    const { docs } = await query.limit(400).get();
    if (!docs.length) return;
    const batch = admin.firestore().batch();
    docs.forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
}

async function deleteDoctorActivity(doctorId) {
  const store = admin.firestore();
  const { docs } = await store.collection('activity_people').where('doctorId', '==', doctorId).get();
  for (const person of docs) {
    await deleteAllFound(store.collection('activity_log').where('device', '==', person.id));
    await person.ref.delete();
  }
}

async function deleteOldActivity() {
  if (!adminApp) return;
  const store = admin.firestore();
  const before = Date.now() - ACTIVITY_DAYS * 86400000;
  await deleteAllFound(store.collection('activity_log').where('at', '<', before));
  await deleteAllFound(store.collection('activity_people').where('seen', '<', before));
}
const cleanActivity = () => deleteOldActivity().catch(e => console.error("Old activity was not deleted:", e.message));
setTimeout(cleanActivity, 60000); // a restart must not postpone it for another day
setInterval(cleanActivity, 86400000);

app.get('/api/admin/activity', requireLocalAdmin, async (req, res) => {
  try {
    if (!adminApp) throw httpError(503, "The database is not connected");
    const days = [1, 7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    const store = admin.firestore();
    const LIMIT = 2000;
    const since = Date.now() - days * 86400000;
    const { docs } = await store.collection('activity_people').where('seen', '>=', since).orderBy('seen', 'desc').limit(LIMIT).get();
    const people = docs.map(doc => ({ device: doc.id, ...doc.data() }));

    const ids = [...new Set(people.map(p => p.doctorId).filter(Boolean))];
    const doctors = {};
    for (let i = 0; i < ids.length; i += 300) {
      const refs = ids.slice(i, i + 300).map(id => store.collection('doctors').doc(id));
      for (const snap of await store.getAll(...refs, { fieldMask: ['name', 'clinicName', 'phone', 'subscription'] })) {
        if (snap.exists) doctors[snap.id] = snap.data();
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    res.json({
      days, since, steps: ACTIVITY_STEPS, full: docs.length === LIMIT,
      people: people.map(({ doctorId, ...p }) => {
        const doctor = doctors[doctorId];
        const plan = doctor?.subscription;
        return {
          ...p, known: !!doctor, name: doctor?.name || '', clinic: doctor?.clinicName || '', phone: doctor?.phone || '',
          pro: plan?.status === 'active' && (!plan.expiresAt || plan.expiresAt >= today)
        };
      })
    });
  } catch (error) {
    sendRouteError(res, "Admin activity", error);
  }
});

app.get('/api/admin/activity/:device', requireLocalAdmin, async (req, res) => {
  try {
    if (!adminApp) throw httpError(503, "The database is not connected");
    const { device } = req.params;
    if (!/^[a-z0-9]{20,40}$/.test(device)) throw httpError(400, "Invalid device");
    const { docs } = await admin.firestore().collection('activity_log').where('device', '==', device).get();
    const events = docs.flatMap(doc => doc.data().events).sort((a, b) => b.t - a.t);
    res.json({ events: events.slice(0, 500), more: events.length > 500 });
  } catch (error) {
    sendRouteError(res, "Admin activity", error);
  }
});

// ===== USER ISSUE REPORT ENDPOINT =====
app.post('/api/report-issue', limitRequests('issue', 5, 60000), async (req, res) => {
  try {
    const { userId, userName, userRole, category, description, email, phone, lang, platform, userAgent, createdAt } = req.body;

    if (!description || !email) {
      return res.status(400).json({ error: "Missing required fields (description, email)" });
    }

    const reportRecord = {
      id: 'iss_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      userId: userId || 'anonymous',
      userName: userName || 'User',
      userRole: userRole || 'user',
      category: category || 'Other',
      description: description || '',
      email: email || '',
      phone: phone || null,
      lang: lang || 'en',
      platform: platform || 'Web App',
      userAgent: userAgent || '',
      createdAt: createdAt || new Date().toISOString()
    };

    console.log("[USER ISSUE REPORT RECEIVED]:", reportRecord);

    // 1. Save locally to issue_reports.json
    saveIssueReport(reportRecord);

    // 2. Send instant response to client
    res.json({ success: true, message: "Issue report received and recorded", id: reportRecord.id, ticketId: reportRecord.id });

    // 3. Background tasks: Resend email & Firestore backup
    setImmediate(async () => {
      sendIssueReportEmail(reportRecord).catch(err => {
        console.warn("Resend email delivery notice:", err.message);
      });

      if (admin && admin.firestore) {
        try {
          await admin.firestore().collection('issue_reports').add(reportRecord);
        } catch (e) {}
      }
    });
  } catch (error) {
    console.error("Issue report error:", error);
    res.status(500).json({ error: error.message || "Internal server error" });
  }
});

const PORT = process.env.PORT || 5001;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Medko Secure Server running on port ${PORT} bound to 0.0.0.0`);
});
