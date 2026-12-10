require('dotenv').config();
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

const User = require('./models/User');
const Provider = require('./models/Provider');
const Emergency = require('./models/Emergency');

let firebaseReady = false;
try {
  const localPath = path.join(__dirname, 'firebase-service-account.json');
  const renderSecretPath = '/etc/secrets/firebase-service-account.json';

  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    initializeApp({ credential: cert(serviceAccount) });
    firebaseReady = true;
    console.log('Firebase Admin initialized from environment variable.');
  } else if (fs.existsSync(localPath)) {
    const serviceAccount = require(localPath);
    initializeApp({ credential: cert(serviceAccount) });
    firebaseReady = true;
    console.log('Firebase Admin initialized from local JSON file.');
  } else if (fs.existsSync(renderSecretPath)) {
    const serviceAccount = require(renderSecretPath);
    initializeApp({ credential: cert(serviceAccount) });
    firebaseReady = true;
    console.log('Firebase Admin initialized from Render Secret File.');
  } else {
    console.warn('Warning: firebase-service-account.json not found. Push notifications disabled.');
  }
} catch (err) {
  console.error('Firebase Admin initialization error:', err.message);
}

function getDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

const MAX_NEAREST_PROVIDERS = 10;
const recentSosLocks = [];

function cleanupSosLocks() {
  const cutoff = Date.now() - 45 * 1000;
  while (recentSosLocks.length > 0 && recentSosLocks[0].timestamp < cutoff) {
    recentSosLocks.shift();
  }
}

function findInMemoryDuplicate(lat, lng, userId) {
  cleanupSosLocks();
  for (let i = recentSosLocks.length - 1; i >= 0; i--) {
    const entry = recentSosLocks[i];
    if (userId && entry.userId && entry.userId.toString() === userId.toString()) {
      return entry;
    }
    if (
      typeof lat === 'number' &&
      typeof lng === 'number' &&
      typeof entry.lat === 'number' &&
      typeof entry.lng === 'number'
    ) {
      if (getDistanceKm(lat, lng, entry.lat, entry.lng) <= 0.15) {
        return entry;
      }
    }
  }
  return null;
}

function registerSosLock(emergencyId, lat, lng, userId) {
  cleanupSosLocks();
  recentSosLocks.push({
    emergencyId,
    userId: userId ? userId.toString() : null,
    lat: typeof lat === 'number' ? lat : null,
    lng: typeof lng === 'number' ? lng : null,
    timestamp: Date.now()
  });
}

async function findRecentDuplicateEmergency(lat, lng, userId) {
  const cutoff = new Date(Date.now() - 45 * 1000);
  const recent = await Emergency.find({
    status: 'Pending',
    createdAt: { $gte: cutoff }
  }).sort({ createdAt: -1 }).lean();

  for (const emp of recent) {
    if (userId && emp.userId && emp.userId.toString() === userId.toString()) {
      return emp;
    }
    const eLat = emp.location?.lat;
    const eLng = emp.location?.lng;
    if (
      typeof lat === 'number' &&
      typeof lng === 'number' &&
      typeof eLat === 'number' &&
      typeof eLng === 'number'
    ) {
      if (getDistanceKm(lat, lng, eLat, eLng) <= 0.15) {
        return emp;
      }
    }
  }
  return null;
}

async function getNearestProviderIds(lat, lng, service, limit = MAX_NEAREST_PROVIDERS) {
  const query = {
    'location.lat': { $ne: null },
    'location.lng': { $ne: null }
  };

  if (service && service !== 'All Emergency' && service !== 'General SOS') {
    query.serviceType = service;
  }

  const providers = await Provider.find(query).select('_id location').lean();

  return providers
    .map((p) => ({
      id: p._id,
      distance: getDistanceKm(lat, lng, p.location.lat, p.location.lng)
    }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit)
    .map((p) => p.id);
}

const app = express();
const server = http.createServer(app);

mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('MongoDB successfully connected!'))
  .catch(err => console.error('MongoDB connection error:', err));

const io = new Server(server, {
  cors: {
    origin: true,
    methods: ['GET', 'POST'],
    credentials: true
  },
  transports: ['polling', 'websocket'],
  allowEIO3: true,
  pingTimeout: 60000,
  pingInterval: 25000,
  maxHttpBufferSize: 1e7
});

function emitToTargetedProviders(providerIds, eventName, payload) {
  (providerIds || []).forEach((pid) => {
    io.to(`provider_${pid.toString()}`).emit(eventName, payload);
  });
}

function emitEmergencyAlert(providerIds, eventName, payload) {
  emitToTargetedProviders(providerIds, eventName, payload);
  io.to('citizens').emit(eventName, payload);
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(cors({
  origin: true,
  methods: ['GET', 'POST'],
  credentials: true
}));

app.use(express.json({ limit: '50mb' }));

const sanitizeObject = (obj) => {
  if (!obj || typeof obj !== 'object') return obj;
  for (const key of Object.keys(obj)) {
    if (key.startsWith('$') || key.includes('.')) {
      delete obj[key];
    } else if (typeof obj[key] === 'string') {
      obj[key] = obj[key]
        .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
        .replace(/javascript:/gi, '');
    } else if (typeof obj[key] === 'object') {
      sanitizeObject(obj[key]);
    }
  }
  return obj;
};

app.use((req, res, next) => {
  if (req.body) sanitizeObject(req.body);
  if (req.query) sanitizeObject(req.query);
  if (req.params) sanitizeObject(req.params);
  next();
});

const rateLimitMap = new Map();
const rateLimiter = (maxRequests, windowMs) => (req, res, next) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { count: 0, resetTime: now + windowMs };
  if (now > entry.resetTime) {
    entry.count = 1;
    entry.resetTime = now + windowMs;
  } else {
    entry.count += 1;
  }
  rateLimitMap.set(ip, entry);
  if (entry.count > maxRequests) {
    return res.status(429).json({
      success: false,
      message: 'Too many requests from this device. Please wait a few minutes.'
    });
  }
  next();
};

app.use('/api/auth', rateLimiter(60, 15 * 60 * 1000));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir);
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const safeExt = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, '') || '.jpg';
    cb(null, file.fieldname + '-' + uniqueSuffix + safeExt);
  }
});

const fileFilter = (req, file, cb) => {
  if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/') || file.mimetype.startsWith('audio/')) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file format. Please upload an image.'), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 50 * 1024 * 1024 }
});

app.use('/uploads', express.static(uploadDir));

const JWT_SECRET = process.env.JWT_SECRET || 'your_super_secret_jwt_key';

function isValidBangladeshiNID(nid, dob) {
  const cleaned = String(nid || '').trim();
  if (!/^(?:\d{10}|\d{13}|\d{17})$/.test(cleaned)) {
    return { valid: false, message: 'Invalid NID! Must be a valid 10, 13, or 17 digit Bangladeshi NID number.' };
  }
  if (/^(\d)\1+$/.test(cleaned)) {
    return { valid: false, message: 'Fake repeating digits are not allowed as NID.' };
  }
  if (dob && cleaned.length === 17) {
    const birthYear = new Date(dob).getFullYear().toString();
    if (birthYear && birthYear.length === 4 && !cleaned.startsWith(birthYear)) {
      return { valid: false, message: `17-digit NID must start with your birth year (${birthYear}).` };
    }
  }
  return { valid: true, cleaned };
}

app.get('/api/ping', (req, res) => {
  res.json({ ok: true, firebaseReady, timestamp: Date.now() });
});

app.post('/api/auth/user/register', upload.single('nidPhoto'), async (req, res) => {
  try {
    const { username, password, nidNumber, dob, phone } = req.body;
    if (!username || !password || !nidNumber) {
      return res.status(400).json({ success: false, message: 'Username, Password and NID Number are required.' });
    }

    const nidCheck = isValidBangladeshiNID(nidNumber, dob);
    if (!nidCheck.valid) {
      return res.status(400).json({ success: false, message: nidCheck.message });
    }

    const existingUser = await User.findOne({ username: username.trim() });
    if (existingUser) {
      return res.status(400).json({ success: false, message: 'Username already exists' });
    }

    const existingNid = await User.findOne({ nidNumber: nidCheck.cleaned });
    if (existingNid) {
      return res.status(400).json({ success: false, message: 'This NID Card is already registered with another account!' });
    }

    const nidPhotoUrl = req.file ? `/uploads/${req.file.filename}` : null;

    const user = new User({
      username: username.trim(),
      password,
      nidNumber: nidCheck.cleaned,
      dob: dob || '',
      nidVerified: true,
      phone: phone || '',
      nidPhotoUrl: nidPhotoUrl
    });
    await user.save();

    const token = jwt.sign({ id: user._id, role: 'user' }, JWT_SECRET, { expiresIn: '30d' });
    res.json({
      success: true,
      token,
      user: {
        id: user._id,
        username: user.username,
        nidNumber: user.nidNumber,
        dob: user.dob,
        nidVerified: true,
        phone: user.phone || '',
        bloodGroup: user.bloodGroup || '',
        medicalNotes: user.medicalNotes || '',
        nidPhotoUrl: user.nidPhotoUrl
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/auth/user/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const user = await User.findOne({ username: String(username || '').trim() });
    if (!user) return res.status(400).json({ success: false, message: 'Invalid credentials' });

    const isMatch = await user.comparePassword(password);
    if (!isMatch) return res.status(400).json({ success: false, message: 'Invalid credentials' });

    const token = jwt.sign({ id: user._id, role: 'user' }, JWT_SECRET, { expiresIn: '30d' });
    res.json({
      success: true,
      token,
      user: {
        id: user._id,
        username: user.username,
        nidNumber: user.nidNumber || '',
        dob: user.dob || '',
        nidVerified: Boolean(user.nidNumber),
        phone: user.phone || '',
        bloodGroup: user.bloodGroup || '',
        medicalNotes: user.medicalNotes || ''
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/auth/user/profile', async (req, res) => {
  try {
    const { userId, phone, bloodGroup, medicalNotes, nidNumber } = req.body;
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (phone !== undefined) user.phone = phone;
    if (bloodGroup !== undefined) user.bloodGroup = bloodGroup;
    if (medicalNotes !== undefined) user.medicalNotes = medicalNotes;
    if (nidNumber && !user.nidNumber) {
      const check = isValidBangladeshiNID(nidNumber);
      if (check.valid) {
        user.nidNumber = check.cleaned;
        user.nidVerified = true;
      }
    }
    await user.save();

    res.json({
      success: true,
      user: {
        id: user._id,
        username: user.username,
        nidNumber: user.nidNumber || '',
        nidVerified: Boolean(user.nidNumber),
        phone: user.phone || '',
        bloodGroup: user.bloodGroup || '',
        medicalNotes: user.medicalNotes || ''
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/user/device-sync', async (req, res) => {
  try {
    const { userId, fcmToken, lat, lng } = req.body;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ success: false, message: 'Valid userId is required' });
    }

    const updateFields = {};
    if (fcmToken) updateFields.fcmToken = fcmToken;
    if (typeof lat === 'number' && typeof lng === 'number') {
      updateFields.lastLocation = { lat, lng, updatedAt: new Date() };
    }

    await User.findByIdAndUpdate(userId, { $set: updateFields });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/user/device-logout', async (req, res) => {
  try {
    const { userId } = req.body;
    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      await User.findByIdAndUpdate(userId, {
        $set: {
          fcmToken: null,
          lastLocation: { lat: null, lng: null, updatedAt: null }
        }
      });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/auth/provider/register', async (req, res) => {
  try {
    const { serviceName, email, password, serviceType, lat, lng } = req.body;
    let provider = await Provider.findOne({ email });
    if (provider) return res.status(400).json({ success: false, message: 'Email already exists' });

    const providerData = { serviceName, email, password, serviceType };
    if (typeof lat === 'number' && typeof lng === 'number') {
      providerData.location = { lat, lng, updatedAt: new Date() };
    }

    provider = new Provider(providerData);
    await provider.save();

    const token = jwt.sign({ id: provider._id, role: 'provider' }, JWT_SECRET, { expiresIn: '7d' });
    res.json({
      success: true,
      token,
      provider: {
        id: provider._id,
        serviceName: provider.serviceName,
        email: provider.email,
        serviceType: provider.serviceType
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/auth/provider/login', async (req, res) => {
  try {
    const { email, password, lat, lng } = req.body;
    const provider = await Provider.findOne({ email });
    if (!provider) return res.status(400).json({ success: false, message: 'Invalid credentials' });

    const isMatch = await provider.comparePassword(password);
    if (!isMatch) return res.status(400).json({ success: false, message: 'Invalid credentials' });

    if (typeof lat === 'number' && typeof lng === 'number') {
      provider.location = { lat, lng, updatedAt: new Date() };
      await provider.save();
    }

    const token = jwt.sign({ id: provider._id, role: 'provider' }, JWT_SECRET, { expiresIn: '7d' });
    res.json({
      success: true,
      token,
      provider: {
        id: provider._id,
        serviceName: provider.serviceName,
        email: provider.email,
        serviceType: provider.serviceType
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/sos/auto-trigger', async (req, res) => {
  try {
    const { userId, lat, lng } = req.body;
    if (!userId) return res.status(400).json({ success: false, message: 'userId required' });

    const location = { lat: Number(lat) || 23.8103, lng: Number(lng) || 90.4125 };

    await new Promise((resolve) => setTimeout(resolve, 2500));

    const memDup = findInMemoryDuplicate(location.lat, location.lng, userId);
    if (memDup) {
      return res.json({ success: true, id: memDup.emergencyId, deduplicated: true });
    }

    const dbDup = await findRecentDuplicateEmergency(location.lat, location.lng, userId);
    if (dbDup) {
      return res.json({ success: true, id: dbDup.emergencyId, deduplicated: true });
    }

    const sosId = 'SOS-AUTO-' + Date.now();
    registerSosLock(sosId, location.lat, location.lng, userId);

    const validUserId = mongoose.Types.ObjectId.isValid(userId) ? userId : null;
    const user = validUserId ? await User.findById(validUserId).lean() : null;
    const targetProviderIds = await getNearestProviderIds(location.lat, location.lng, 'All Emergency', MAX_NEAREST_PROVIDERS);

    const savedEmergency = await Emergency.findOneAndUpdate(
      { emergencyId: sosId },
      {
        $set: {
          userId: validUserId,
          emergencyId: sosId,
          service: 'All Emergency',
          message: '🚨 AUTO CRASH DETECTED! Rider did not respond within 20 seconds.',
          location,
          targetProviderIds,
          assignedProviderId: null,
          profile: {
            name: user?.username || 'Citizen',
            nidNumber: user?.nidNumber || 'Verified Citizen',
            phone: user?.phone || 'Not Provided',
            bloodGroup: user?.bloodGroup || 'N/A',
            medicalNotes: user?.medicalNotes || 'Auto Crash Detected (Unconscious/No Response)'
          }
        },
        $setOnInsert: { status: 'Pending', chatMessages: [], aliasIds: [] }
      },
      { upsert: true, new: true, strict: false }
    ).lean();

    const sosReport = {
      ...savedEmergency,
      id: savedEmergency.emergencyId,
      chatMessages: savedEmergency.chatMessages || []
    };

    emitEmergencyAlert(targetProviderIds, 'new_emergency', sosReport);

    if (firebaseReady) {
      const query = {
        fcmToken: { $ne: null },
        'lastLocation.lat': { $ne: null },
        'lastLocation.lng': { $ne: null }
      };
      if (validUserId) {
        query._id = { $ne: validUserId };
      }
      const candidates = await User.find(query).select('fcmToken lastLocation').lean();
      const nearbyTokens = [];
      for (const u of candidates) {
        const dist = getDistanceKm(location.lat, location.lng, u.lastLocation.lat, u.lastLocation.lng);
        if (dist <= 1.0 && u.fcmToken) nearbyTokens.push(u.fcmToken);
      }
      if (nearbyTokens.length > 0) {
        await getMessaging().sendEachForMulticast({
          notification: {
            title: '🚨 AUTO CRASH SOS DETECTED!',
            body: `${user?.username || 'A rider'} had an accident within 1km and did not respond!`
          },
          data: { sosId, service: 'All Emergency', lat: String(location.lat), lng: String(location.lng) },
          android: {
            priority: 'high',
            notification: {
              channelId: 'sos_emergency_channel',
              sound: 'default',
              notificationPriority: 'PRIORITY_MAX',
              visibility: 'PUBLIC'
            }
          },
          tokens: nearbyTokens
        });
      }
    }

    res.json({ success: true, id: sosId, notifiedProviders: targetProviderIds.length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/sos/update', upload.fields([
  { name: 'voice', maxCount: 1 },
  { name: 'video', maxCount: 1 }
]), async (req, res) => {
  const { id, message } = req.body;
  const voiceFile = req.files && req.files['voice'] ? req.files['voice'][0] : null;
  const videoFile = req.files && req.files['video'] ? req.files['video'][0] : null;

  const voiceUrl = voiceFile ? `/uploads/${voiceFile.filename}` : null;
  const videoUrl = videoFile ? `/uploads/${videoFile.filename}` : null;

  try {
    const emergency = await Emergency.findOne({
      $or: [{ emergencyId: id }, { aliasIds: id }]
    });
    if (emergency) {
      if (message) emergency.message = message;
      if (voiceUrl) emergency.voiceUrl = voiceUrl;
      if (videoUrl) emergency.videoUrl = videoUrl;
      await emergency.save();

      const updateData = {
        id: emergency.emergencyId,
        message: emergency.message,
        voiceUrl: emergency.voiceUrl,
        videoUrl: emergency.videoUrl,
        updateTimestamp: new Date().toISOString()
      };

      if (emergency.assignedProviderId) {
        io.to(`provider_${emergency.assignedProviderId.toString()}`).emit('update_emergency', updateData);
      } else {
        emitToTargetedProviders(emergency.targetProviderIds || [], 'update_emergency', updateData);
      }
      io.to('citizens').emit('update_emergency', updateData);

      res.status(200).json({ success: true, message: 'SOS media updated successfully', updateData });
    } else {
      res.status(404).json({ success: false, message: 'Emergency not found' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

io.on('connection', (socket) => {
  socket.join('citizens');

  socket.on('register_provider', async ({ providerId, lat, lng } = {}) => {
    if (!providerId || !mongoose.Types.ObjectId.isValid(providerId)) return;
    socket.leave('citizens');
    socket.join(`provider_${providerId}`);

    if (typeof lat === 'number' && typeof lng === 'number') {
      await Provider.findByIdAndUpdate(providerId, {
        $set: { location: { lat, lng, updatedAt: new Date() } }
      });
    }

    try {
      const emergencies = await Emergency.find({
        $or: [
          { status: 'Pending', targetProviderIds: providerId },
          { status: 'Dispatched', assignedProviderId: providerId }
        ]
      }).sort({ createdAt: -1 }).lean();

      const formatted = emergencies.map(e => ({
        ...e,
        id: e.emergencyId,
        chatMessages: e.chatMessages || []
      }));
      socket.emit('sync_emergencies', formatted);
    } catch (err) {
      console.error('Error syncing provider emergencies:', err);
    }
  });

  socket.on('provider_presence_location', async ({ providerId, lat, lng } = {}) => {
    if (!providerId || !mongoose.Types.ObjectId.isValid(providerId)) return;
    if (typeof lat !== 'number' || typeof lng !== 'number') return;

    try {
      await Provider.findByIdAndUpdate(providerId, {
        $set: { location: { lat, lng, updatedAt: new Date() } }
      });
    } catch (err) {
      console.error('Error updating provider presence location:', err);
    }
  });

  socket.on('get_emergencies', async (params = {}) => {
    try {
      const providerId = params?.providerId;
      let query = {};

      if (providerId && mongoose.Types.ObjectId.isValid(providerId)) {
        query = {
          $or: [
            { status: 'Pending', targetProviderIds: providerId },
            { status: 'Dispatched', assignedProviderId: providerId }
          ]
        };
      }

      const emergencies = await Emergency.find(query).sort({ createdAt: -1 }).lean();
      const formatted = emergencies.map(e => ({
        ...e,
        id: e.emergencyId,
        chatMessages: e.chatMessages || []
      }));
      socket.emit('sync_emergencies', formatted);
    } catch (err) {
      console.error('Error fetching emergencies:', err);
    }
  });

  socket.on('initial_sos', async (data) => {
    const saveBase64Photo = (base64String) => {
      if (!base64String) return null;
      if (typeof base64String === 'string' && base64String.startsWith('data:image')) {
        return base64String;
      }
      return null;
    };

    try {
      const sosLat = data.location?.lat ?? data.location?.latitude;
      const sosLng = data.location?.lng ?? data.location?.longitude;

      if (data.service === 'All Emergency' && typeof sosLat === 'number' && typeof sosLng === 'number') {
        const memDup = findInMemoryDuplicate(sosLat, sosLng, data.userId);
        const existing = memDup
          ? await Emergency.findOne({ emergencyId: memDup.emergencyId }).lean()
          : await findRecentDuplicateEmergency(sosLat, sosLng, data.userId);

        if (existing && existing.emergencyId !== data.id) {
          const merged = await Emergency.findOneAndUpdate(
            { emergencyId: existing.emergencyId },
            {
              $set: {
                userId: data.userId || existing.userId || null,
                profile: data.profile || existing.profile,
                photoUrl: saveBase64Photo(data.photo) || existing.photoUrl,
                photoFrontUrl: saveBase64Photo(data.photoFront) || existing.photoFrontUrl,
                photoBackUrl: saveBase64Photo(data.photoBack) || existing.photoBackUrl
              },
              $addToSet: { aliasIds: data.id }
            },
            { new: true, strict: false }
          ).lean();

          if (merged) {
            const updatedReport = {
              ...merged,
              id: merged.emergencyId,
              chatMessages: merged.chatMessages || []
            };
            emitEmergencyAlert(merged.targetProviderIds || [], 'new_emergency', updatedReport);
            return;
          }
        }
      }

      registerSosLock(data.id, sosLat, sosLng, data.userId);

      let targetProviderIds = [];
      if (typeof sosLat === 'number' && typeof sosLng === 'number') {
        targetProviderIds = await getNearestProviderIds(sosLat, sosLng, data.service, MAX_NEAREST_PROVIDERS);
      }

      const savedEmergency = await Emergency.findOneAndUpdate(
        { emergencyId: data.id },
        {
          $set: {
            userId: data.userId || null,
            emergencyId: data.id,
            service: data.service,
            location: data.location,
            targetProviderIds,
            assignedProviderId: null,
            photoUrl: saveBase64Photo(data.photo),
            photoFrontUrl: saveBase64Photo(data.photoFront),
            photoBackUrl: saveBase64Photo(data.photoBack),
            profile: data.profile
          },
          $setOnInsert: {
            status: 'Pending',
            chatMessages: [],
            aliasIds: []
          }
        },
        { upsert: true, new: true, strict: false }
      ).lean();

      const sosReport = {
        ...savedEmergency,
        id: savedEmergency.emergencyId,
        chatMessages: savedEmergency.chatMessages || []
      };

      emitEmergencyAlert(targetProviderIds, 'new_emergency', sosReport);

      if (firebaseReady && typeof sosLat === 'number' && typeof sosLng === 'number') {
        const query = {
          fcmToken: { $ne: null },
          'lastLocation.lat': { $ne: null },
          'lastLocation.lng': { $ne: null }
        };
        if (data.userId && mongoose.Types.ObjectId.isValid(data.userId)) {
          query._id = { $ne: data.userId };
        }

        const candidates = await User.find(query).select('fcmToken lastLocation username').lean();
        const nearbyTokens = [];

        for (const u of candidates) {
          const dist = getDistanceKm(sosLat, sosLng, u.lastLocation.lat, u.lastLocation.lng);
          if (dist <= 1.0 && u.fcmToken) {
            nearbyTokens.push(u.fcmToken);
          }
        }

        if (nearbyTokens.length > 0) {
          const victimName = data.profile?.name || 'Someone';
          const messagePayload = {
            notification: {
              title: `🚨 EMERGENCY SOS (${data.service || 'Alert'})`,
              body: `${victimName} within 1km needs immediate help! Tap to open live map.`
            },
            data: {
              sosId: String(data.id),
              service: String(data.service || 'Emergency'),
              lat: String(sosLat),
              lng: String(sosLng)
            },
            android: {
              priority: 'high',
              notification: {
                channelId: 'sos_emergency_channel',
                sound: 'default',
                defaultSound: true,
                defaultVibrateTimings: true,
                notificationPriority: 'PRIORITY_MAX',
                visibility: 'PUBLIC'
              }
            },
            tokens: nearbyTokens
          };

          const response = await getMessaging().sendEachForMulticast(messagePayload);
          console.log(`1km SOS Push sent: ${response.successCount} succeeded, ${response.failureCount} failed.`);
        }
      }
    } catch (err) {
      console.error('Error saving initial SOS:', err);
    }
  });

  socket.on('accept_sos', async (data) => {
    try {
      const providerId = data.providerId && mongoose.Types.ObjectId.isValid(data.providerId)
        ? data.providerId
        : null;

      const updateFields = {
        status: 'Dispatched',
        assignedProviderName: data.providerName || 'Rescue Unit'
      };
      if (providerId) {
        updateFields.assignedProviderId = providerId;
      }

      const updated = await Emergency.findOneAndUpdate(
        { $or: [{ emergencyId: data.id }, { aliasIds: data.id }], status: 'Pending' },
        { $set: updateFields },
        { new: true, strict: false }
      ).lean();

      if (!updated) {
        socket.emit('sos_already_taken', { id: data.id });
        return;
      }

      const targetId = updated.emergencyId;

      if (providerId) {
        io.to(`provider_${providerId}`).emit('update_emergency_status', {
          id: targetId,
          status: 'Dispatched',
          assignedProviderId: providerId
        });

        const otherProviders = (updated.targetProviderIds || []).filter(
          (pid) => pid.toString() !== providerId.toString()
        );
        emitToTargetedProviders(otherProviders, 'sos_claimed_by_other', { id: targetId });
      } else {
        io.emit('update_emergency_status', { id: targetId, status: 'Dispatched' });
      }

      io.emit('sos_accepted', {
        id: targetId,
        sosId: targetId,
        message: 'Help is on the way!',
        providerName: updated.assignedProviderName
      });
    } catch (err) {
      console.error('Error accepting SOS:', err);
    }
  });

  socket.on('live_location_update', async (data) => {
    try {
      const updated = await Emergency.findOneAndUpdate(
        { $or: [{ emergencyId: data.id }, { aliasIds: data.id }] },
        { $set: { location: data.location } },
        { new: true, strict: false }
      ).lean();

      if (!updated) return;

      const payload = { id: updated.emergencyId, location: data.location };
      if (updated.assignedProviderId) {
        io.to(`provider_${updated.assignedProviderId.toString()}`).emit('update_emergency_location', payload);
      } else if (updated.targetProviderIds && updated.targetProviderIds.length > 0) {
        emitToTargetedProviders(updated.targetProviderIds, 'update_emergency_location', payload);
      }
      io.to('citizens').emit('update_emergency_location', payload);
    } catch (err) {
      console.error('Error updating live location:', err);
    }
  });

  socket.on('provider_location_update', async (data) => {
    try {
      const updated = await Emergency.findOneAndUpdate(
        { $or: [{ emergencyId: data.id }, { aliasIds: data.id }] },
        { $set: { providerLocation: data.location } },
        { new: true, strict: false }
      ).lean();

      const targetId = updated ? updated.emergencyId : data.id;
      io.emit('rescue_team_location', { id: targetId, location: data.location });
    } catch (err) {
      console.error('Error updating provider live location:', err);
    }
  });

  socket.on('send_chat_message', async (data) => {
    const chatItem = {
      msgId: 'MSG-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
      sosId: data.sosId,
      senderName: data.senderName,
      senderRole: data.senderRole,
      text: data.text || '',
      image: data.image || null,
      timestamp: Date.now()
    };

    try {
      const updated = await Emergency.findOneAndUpdate(
        { $or: [{ emergencyId: data.sosId }, { aliasIds: data.sosId }] },
        { $push: { chatMessages: chatItem } },
        { new: true, strict: false }
      ).lean();
      if (updated) {
        chatItem.sosId = updated.emergencyId;
      }
    } catch (err) {
      console.error('Error saving chat message:', err);
    }

    io.emit('receive_chat_message', chatItem);
  });

  socket.on('delete_sos', async (data) => {
    try {
      const deleted = await Emergency.findOneAndDelete({
        $or: [{ emergencyId: data.id }, { aliasIds: data.id }]
      }).lean();

      const deletedIds = new Set([data.id]);
      if (deleted) {
        deletedIds.add(deleted.emergencyId);
        (deleted.aliasIds || []).forEach((aid) => deletedIds.add(aid));
      }

      deletedIds.forEach((delId) => {
        if (deleted && deleted.targetProviderIds && deleted.targetProviderIds.length > 0) {
          emitToTargetedProviders(deleted.targetProviderIds, 'sos_deleted', { id: delId });
        } else {
          io.emit('sos_deleted', { id: delId });
        }
        io.to('citizens').emit('sos_deleted', { id: delId });
      });
    } catch (err) {
      console.error('Error deleting SOS:', err);
    }
  });

  socket.on('disconnect', () => {});
});

app.use((err, req, res, next) => {
  console.error('Backend Catch:', err.message);
  res.status(500).json({
    success: false,
    message: err.message || 'Server encountered an error. The file might be too large.'
  });
});

const PORT = process.env.PORT || 5000;
const SELF_PING_URL = process.env.RENDER_EXTERNAL_URL || 'https://smart-sos-system.onrender.com';

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  if (process.env.NODE_ENV === 'production' || process.env.RENDER_EXTERNAL_URL) {
    setInterval(() => {
      https.get(`${SELF_PING_URL}/api/ping`, (res) => {
        res.resume();
      }).on('error', () => {});
    }, 10 * 60 * 1000);
  }
});