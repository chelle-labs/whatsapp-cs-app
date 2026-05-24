require('dotenv').config();
const express = require('express');
const axios = require('axios');
const http = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('./db');
let agents = [];

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const activeConversations = new Set();
const multer = require('multer');
const upload = multer({ dest: 'uploads/' });


app.use(express.json());
// Boot: init tables then load agents into memory
db.initDB().then(async () => {
  agents = await db.getAllAgents();
  console.log(`✅ Loaded ${agents.length} agents from DB`);
}).catch(err => console.error('❌ DB init failed:', err));
app.use(express.static('public'));

const queue = [];
const conversations = {};
const customerChatIds = {};

async function assignAgent(phone) {
  const existing = await db.getAssignment(phone);
  if (existing) {
    const agent = agents.find(a => a.id === existing.agent_id);
    if (agent?.online && agent?.available) {
      agent.available = false;
      return agent.id;
    } else {
      if (!queue.find(q => q.phone === phone)) queue.push({ phone, agentId: existing.agent_id });
      return existing.agent_id;
    }
  }

  const agent = agents.find(a => a.online && a.available);
  if (agent) {
    agent.available = false;
    await db.saveAssignment(phone, agent.id);
    return agent.id;
  }

  const onlineAgent = agents.find(a => a.online);
  if (onlineAgent) {
    if (!queue.find(q => q.phone === phone)) queue.push({ phone, agentId: onlineAgent.id });
    await db.saveAssignment(phone, onlineAgent.id);
    return onlineAgent.id;
  }

  if (!queue.find(q => q.phone === phone)) queue.push({ phone, agentId: null });
  return null;
}
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const agent = await db.getAgentByUsername(username);
  if (!agent || !bcrypt.compareSync(password, agent.password)) {
    return res.status(401).json({ message: 'Invalid credentials' });
  }
  if (!agent.active) {
    return res.status(403).json({ message: 'Account deactivated. Please contact your administrator.' });
  }

  const token = jwt.sign(
    { id: agent.id, name: agent.name, username: agent.username, role: agent.role },
    process.env.JWT_SECRET,
    { expiresIn: '8h' }
  );

  await db.logLogin({
    agent_id: agent.id,
    agent_name: agent.name,
    username: agent.username,
    role: agent.role,
    ip: req.headers['x-forwarded-for'] || req.ip || null,
    user_agent: req.headers['user-agent'] || null
  });

  res.json({ token, agent: { id: agent.id, name: agent.name, role: agent.role } });
});

function verifyToken(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth) return res.status(401).json({ message: 'No token' });
  try {
    req.agent = jwt.verify(auth.split(' ')[1], process.env.JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ message: 'Invalid token' });
  }
}

async function tryAssignQueue(agent) {
  let idx = queue.findIndex(q => q.agentId === agent.id);
  if (idx === -1) idx = queue.findIndex(q => q.agentId === null);
  if (idx === -1 || !agent.online || !agent.available) return;

  const { phone } = queue.splice(idx, 1)[0];
  agent.available = false;

  const existing = await db.getAssignment(phone);
  if (!existing) await db.saveAssignment(phone, agent.id);

  console.log(`🔔 Queue: ${agent.name} → ${phone}`);

  const msgs = await db.getMessages(phone);
  const lastMsg = msgs.slice(-1)[0]?.text || '';

  io.emit('chat_assigned', { phone, agentId: agent.id, agentName: agent.name });
  io.emit('new_message', { from: phone, text: lastMsg, agentId: agent.id, agentName: agent.name });
}

function isOutsideOperationalHours(setting) {
  if (!setting || !setting.enabled) return false;

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
  const currentDay = now.getDay(); // 0=Sun, 1=Mon ... 6=Sat
  const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const activeDays = setting.active_days.split(',').map(Number);
  const isWorkDay = activeDays.includes(currentDay);
  const isWorkHour = currentTime >= setting.start_time && currentTime <= setting.end_time;

  // outside hours = it's a workday but outside hours, OR it's not a workday at all
  return !isWorkDay || !isWorkHour;
}

function allAgentsOffline() {
  return agents.filter(a => a.role === 'agent' && a.active).every(a => !a.online);
}

function isOutsideOperationalHours(setting) {
  if (!setting || !setting.enabled) return false;

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
  const currentDay = now.getDay(); // 0=Sun, 1=Mon ... 6=Sat
  const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const activeDays = setting.active_days.split(',').map(Number);
  const isWorkDay = activeDays.includes(currentDay);
  const isWorkHour = currentTime >= setting.start_time && currentTime <= setting.end_time;

  // outside hours = it's a workday but outside hours, OR it's not a workday at all
  return !isWorkDay || !isWorkHour;
}

function allAgentsOffline() {
  return agents.filter(a => a.role === 'agent' && a.active).every(a => !a.online);
}

app.post('/webhook', async (req, res) => {
  const body = req.body;
  if (body.event === 'message' && !body.payload?.fromMe) {
    const rawFrom = body.payload?.from;
    let from = rawFrom;
    let displayFrom = rawFrom?.replace('@c.us', '').replace('@lid', '').replace('@s.whatsapp.net', '');

    // if it's a LID, try to resolve real phone number via WAHA
    if (rawFrom?.includes('@lid')) {
      try {
        const contactRes = await axios.get(
          `${process.env.WAHA_API_URL}/api/contacts?contactId=${rawFrom}&session=${process.env.WAHA_SESSION || 'default'}`,
          { headers: { 'X-Api-Key': process.env.WAHA_API_KEY }, timeout: 3000 }
        );
        const resolved = contactRes.data?.id?.user || contactRes.data?.number;
        if (resolved) {
          displayFrom = resolved;
          from = `${resolved}@c.us`;
        }
      } catch (err) {
        console.log('⚠️ Could not resolve LID, using LID as identifier');
        from = rawFrom; // fallback to LID
        displayFrom = rawFrom.replace('@lid', '');
      }
    } else {
      from = rawFrom;
      displayFrom = rawFrom?.replace('@c.us', '').replace('@s.whatsapp.net', '');
      if (displayFrom?.startsWith('0')) displayFrom = '62' + displayFrom.slice(1);
    }

    const normalizedFrom = displayFrom?.replace(/\D/g, '');
    if (normalizedFrom?.startsWith('0')) displayFrom = '62' + normalizedFrom.slice(1);

    const text = body.payload?.body;
    const mediaUrl = body.payload?.mediaUrl || null;
    const mediaType = body.payload?.mimetype || null;

    if (displayFrom) {
      await db.saveChatId(displayFrom, from); // save LID or @c.us as chatId
      await db.saveMessage(displayFrom, 'customer', text || null, mediaUrl, mediaType);
      const existing = await db.getAssignment(displayFrom);
      const agentId = existing?.agent_id || await assignAgent(displayFrom);
      const agent = agents.find(a => a.id === agentId);

      io.emit('new_message', {
        from: displayFrom, text: text || '📷 Image', agentId,
        agentName: agent?.name || null, mediaUrl, mediaType
      });
      io.emit('owner_new_chat', { from: displayFrom, text: text || '📷 Image', status: 'queued' });
      if (agentId) {
        setTimeout(() => io.emit('chat_assigned', {
          phone: displayFrom, agentId, agentName: agent?.name || null
        }), 500);
      }

      // auto-reply logic
      try {
        const autoReply = await db.getAutoReply();
        const outside = isOutsideOperationalHours(autoReply);
        const allOffline = allAgentsOffline();
        const alreadySent = await db.hasAutoRepliedToday(displayFrom);

        if (outside && allOffline && !alreadySent) {
          const chatId = await db.getChatId(displayFrom) || from;
          const replyText = autoReply.message;
          await db.saveMessage(displayFrom, 'auto', replyText, null, null, 'Auto Reply');
          await db.markAutoReplied(displayFrom);
          io.emit('owner_new_chat', { from: displayFrom, text: text || '📷 Image', status: 'queued' });
          setTimeout(() => {
            io.emit('reply_sent', { to: displayFrom, text: replyText, senderName: 'Auto Reply' });
          }, 300);
          try {
            await axios.post(
              `${process.env.WAHA_API_URL}/api/sendText`,
              { session: process.env.WAHA_SESSION || 'default', chatId, text: replyText },
              { headers: { 'X-Api-Key': process.env.WAHA_API_KEY }, timeout: 5000 }
            );
          } catch (err) {
            console.log(`⚠️ Auto-reply WAHA error:`, err.response?.data || err.message);
          }
        }
      } catch (err) {
        console.error('❌ Auto-reply error:', err.message);
      }
    }
  }
  res.sendStatus(200);
});

app.post('/api/send-image', verifyToken, upload.single('image'), async (req, res) => {
  const { to } = req.body;
  const file = req.file;
  if (!file || !to) return res.status(400).json({ message: 'Missing image or recipient' });

  const chatId = db.getChatId(to) || `${to}@c.us`;
  const fs = require('fs');
  const imageData = fs.readFileSync(file.path).toString('base64');
  const mimetype = file.mimetype;

  try {
    await axios.post(
      `${process.env.WAHA_API_URL}/api/sendImage`,
      {
        session: process.env.WAHA_SESSION || 'default',
        chatId,
        file: {
          mimetype,
          filename: file.originalname,
          data: imageData
        },
        caption: ''
      },
      { headers: { 'X-Api-Key': process.env.WAHA_API_KEY } }
    );
    const mediaUrl = `/uploads/${file.filename}`;
    db.saveMessage(to, 'agent', null, mediaUrl, mimetype);
    io.emit('reply_sent', { to, text: null, mediaUrl, mediaType: mimetype });
    res.json({ success: true, mediaUrl });
  } catch (err) {
    console.error('❌ Image send error:', err.response?.data || err.message);

    const mediaUrl = `/uploads/${file.filename}`;
    db.saveMessage(to, 'agent', null, mediaUrl, mimetype);
    io.emit('reply_sent', { to, text: null, mediaUrl, mediaType: mimetype });
    res.json({ success: true, mediaUrl, devMode: true, note: 'Image saved locally, WAHA Plus required to send to customer' });
  }
});

app.use('/uploads', express.static('uploads'));

app.get('/api/conversations', verifyToken, async (req, res) => {
  if (req.agent.role === 'owner') {
    const allPhones = await db.getAllPhones();
    const all = await Promise.all(allPhones.map(async phone => ({
      phone, messages: await db.getMessages(phone)
    })));
    return res.json(all);
  }
  res.json(await db.getAllConversations(req.agent.id));
});

app.get('/api/messages/:phone', verifyToken, async (req, res) => {
  res.json(await db.getMessages(req.params.phone));
});


app.get('/api/owner/overview', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });

  // Read all assignments directly from PostgreSQL — not in-memory
  const { rows } = await db.pool.query(`
    SELECT a.phone, a.agent_id, ag.name as agent_name
    FROM assignments a
    LEFT JOIN agents ag ON ag.id = a.agent_id
    ORDER BY a.created_at DESC
  `);

  const assigned = rows.map(r => ({
    phone: r.phone,
    agentId: r.agent_id,
    agentName: r.agent_name || 'Unknown',
    status: 'assigned'
  }));

  res.json({ assigned, queued: [] });
});

app.post('/api/close', verifyToken, async (req, res) => {
  const { phone } = req.body;
  const agent = agents.find(a => a.id === req.agent.id);
  activeConversations.delete(phone);
  if (agent) { agent.available = true; tryAssignQueue(agent); }
  io.emit('chat_closed', { phone, agentId: req.agent.id, agentName: agent?.name || null });
  res.json({ success: true });
});

app.get('/api/active', verifyToken, (req, res) => {
  res.json([...activeConversations]);
});

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('No token'));
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.agentId = decoded.id;
    socket.agentName = decoded.name;
    next();
  } catch {
    next(new Error('Invalid token'));
  }
});

io.on('connection', (socket) => {
  console.log(`🖥️ ${socket.agentName} connected`);
  socket.emit('auth_success', { id: socket.agentId, name: socket.agentName });

  socket.on('set_online', (isOnline) => {
    const agent = agents.find(a => a.id === socket.agentId);
    if (!agent) return;
    agent.online = isOnline;
    agent.available = isOnline;
    console.log(`${agent.name} → ${isOnline ? '🟢 online' : '🔴 offline'}`);
    if (isOnline) tryAssignQueue(agent);
    socket.emit('online_status', isOnline);
  });

  socket.on('agent_reply', async ({ to, text }) => {
    let phone = normalizePhone(to);
    const storedChatId = await db.getChatId(phone);
    const chatId = storedChatId || `${phone}@c.us`;
    const agentName = socket.agentName || null;

    await db.saveMessage(phone, 'agent', text, null, null, agentName);
    io.emit('reply_sent', { to: phone, text, senderName: agentName });

    console.log(`📤 Sending to chatId: ${chatId}`); // debug log

    try {
      await axios.post(
        `${process.env.WAHA_API_URL}/api/sendText`,
        { session: process.env.WAHA_SESSION || 'default', chatId, text },
        { headers: { 'X-Api-Key': process.env.WAHA_API_KEY }, timeout: 5000 }
      );
    } catch (err) {
      console.error('❌ WAHA error:', err.response?.data || err.message);
    }
  });

  app.post('/api/broadcast', verifyToken, async (req, res) => {
    const { phones, message } = req.body;
    if (!phones || !message) return res.status(400).json({ message: 'Missing phones or message' });

    const results = [];
    for (const phone of phones) {
      try {
        const chatId = db.getChatId(phone) || `${phone}@c.us`;
        await axios.post(
          `${process.env.WAHA_API_URL}/api/sendText`,
          { session: process.env.WAHA_SESSION || 'default', chatId, text: message },
          { headers: { 'X-Api-Key': process.env.WAHA_API_KEY }, timeout: 5000 }
        );
        db.saveMessage(phone, 'agent', message);
        results.push({ phone, success: true });
      } catch (err) {
        console.log(`⚠️ WAHA unavailable for ${phone}, saving to DB only`);
        db.saveMessage(phone, 'agent', message);
        results.push({ phone, success: true, devMode: true });
      }

      io.emit('reply_sent', { to: phone, text: message });
    }

    res.json({ results });
  });

  socket.on('disconnect', () => {
    const agent = agents.find(a => a.id === socket.agentId);
    if (agent) {
      agent.online = false;
      agent.available = false;
      console.log(`${agent.name} → disconnected`);
    }
  });
});

function broadcastQueueUpdate() {
  const queued = queue.map(({ phone, agentId }) => {
    const agent = agents.find(a => a.id === agentId);
    return { phone, agentId, agentName: agent?.name || null };
  });
  io.emit('queue_update', queued);
}

app.get('/api/owner/agent-for/:phone', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const assignment = await db.getAssignment(req.params.phone);
  const agent = await db.getAgentById(assignment?.agent_id);
  res.json({ agentName: agent?.name || 'Unknown' });
});

function saveAgentsFile() {
  const fs = require('fs');
  const path = require('path');
  const agentsFilePath = path.join(__dirname, 'agents.js');
  const agentsToSave = agents.map(a => ({
    id: a.id,
    name: a.name,
    username: a.username,
    password: a.password,
    available: false,
    online: false,
    role: a.role,
    active: a.active
  }));
  const fileContent = `const agents = ${JSON.stringify(agentsToSave, null, 2)};\n\nmodule.exports = agents;\n`;
  try {
    fs.writeFileSync(agentsFilePath, fileContent);
    console.log('✅ agents.js updated');
  } catch (err) {
    console.error('❌ Failed to write agents.js:', err);
  }
}

app.get('/api/agents', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const all = await db.getAllAgents();
  const agentList = all.filter(a => a.role === 'agent').map(a => {
    const runtime = agents.find(r => r.id === a.id);
    return { id: a.id, name: a.name, active: a.active, online: runtime?.online || false, available: runtime?.available || false };
  });
  res.json(agentList);
});

// Get single agent info for owner
app.get('/api/agents/:agentId/info', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const agent = await db.getAgentById(req.params.agentId);
  if (!agent) return res.status(404).json({ message: 'Agent not found' });
  res.json({
    id: agent.id,
    name: agent.name,
    username: agent.username,
    plain_password: null, // passwords are hashed — can't reverse
    created_at: agent.created_at
  });
});

// Edit agent info
app.post('/api/agents/:agentId/edit', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const { name, username, password } = req.body;
  if (!name || !username) return res.status(400).json({ message: 'Name and username required' });

  const existing = await db.getAgentByUsername(username);
  if (existing && existing.id !== req.params.agentId) {
    return res.status(400).json({ message: 'Username already taken' });
  }

  const fields = { name, username };
  if (password) fields.password = bcrypt.hashSync(password, 10);

  await db.updateAgent(req.params.agentId, fields);

  // sync runtime agents list
  const runtime = agents.find(a => a.id === req.params.agentId);
  if (runtime) {
    runtime.name = name;
    runtime.username = username;
    if (password) runtime.password = fields.password;
  }

  res.json({ success: true });
});


app.post('/api/agents', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const { name, username, password } = req.body;
  if (!name || !username || !password) return res.status(400).json({ message: 'All fields required' });
  const exists = await db.getAgentByUsername(username);
  if (exists) return res.status(400).json({ message: 'Username already exists' });
  const newAgent = {
    id: `agent_${Date.now()}`, name, username,
    password: bcrypt.hashSync(password, 10),
    role: 'agent', active: true, online: false, available: false
  };
  await db.saveAgent(newAgent);
  agents.push(newAgent);
  res.json({ success: true, agent: { id: newAgent.id, name, username } });
});

app.delete('/api/agents/:agentId', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const agent = await db.getAgentById(req.params.agentId);
  if (!agent) return res.status(404).json({ message: 'Agent not found' });
  if (agent.active) return res.status(400).json({ message: 'Deactivate agent first' });
  await db.deleteAgent(req.params.agentId);
  const idx = agents.findIndex(a => a.id === req.params.agentId);
  if (idx !== -1) agents.splice(idx, 1);
  res.json({ success: true });
});

app.post('/api/agents/deactivate', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const { agentId, reassignToId } = req.body;
  const agent = await db.getAgentById(agentId);
  const newAgent = await db.getAgentById(reassignToId);
  if (!agent || !newAgent) return res.status(404).json({ message: 'Agent not found' });
  if (agentId === reassignToId) return res.status(400).json({ message: 'Cannot reassign to same agent' });

  const phones = await db.getPhonesByAgent(agentId);
  await db.reassignChats(agentId, reassignToId);
  await db.updateAgent(agentId, { active: false, online: false, available: false });

  const runtime = agents.find(a => a.id === agentId);
  if (runtime) { runtime.active = false; runtime.online = false; runtime.available = false; }

  io.emit('chats_reassigned', { fromAgentId: agentId, toAgentId: reassignToId, phones });
  res.json({ success: true, reassigned: phones.length });
});

app.post('/api/contacts', verifyToken, async (req, res) => {
  const { phone, name } = req.body;
  if (!phone || !name) return res.status(400).json({ message: 'Missing phone or name' });
  await db.saveContact(phone, name, req.agent.id);
  io.emit('contact_updated', { phone, name });
  res.json({ success: true });
});

app.get('/api/contacts', verifyToken, async (req, res) => {
  res.json(await db.getAllContacts());
});

app.get('/api/contacts/:phone/info', verifyToken, async (req, res) => {
  const phone = decodeURIComponent(req.params.phone);
  const contact = await db.getContact(phone);
  if (!contact) return res.status(404).json({ message: 'Contact not found' });

  // get the agent name who created it
  let created_by_name = 'Unknown';
  if (contact.created_by) {
    const agent = await db.getAgentById(contact.created_by);
    created_by_name = agent?.name || 'Unknown';
  }

  res.json({ ...contact, created_by_name });
});

app.post('/api/owner-reply', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });

  const { phone, text } = req.body;
  if (!phone || !text) return res.status(400).json({ message: 'Missing phone or text' });

  const chatId = await db.getChatId(phone) || `${phone}@c.us`;

  // Save with sender = 'agent', sender_name = 'Owner' so agents see who replied
  await db.saveMessage(phone, 'agent', text, null, null, 'Owner');

  io.emit('reply_sent', { to: phone, text, senderName: 'Owner' });

  try {
    await axios.post(
      `${process.env.WAHA_API_URL}/api/sendText`,
      { session: process.env.WAHA_SESSION || 'default', chatId, text },
      { headers: { 'X-Api-Key': process.env.WAHA_API_KEY } }
    );
    res.json({ success: true });
  } catch (err) {
    console.log(`⚠️ WAHA unavailable for ${phone}`);
    res.json({ success: true, devMode: true });
  }
});

function normalizePhone(phone) {
  phone = String(phone).replace(/\D/g, '');
  if (phone.startsWith('0')) phone = '62' + phone.slice(1);
  return phone;
}

// Get internal messages between owner and an agent
app.get('/api/internal/:agentId', verifyToken, async (req, res) => {
  const isOwner = req.agent.role === 'owner';
  const isAgent = req.agent.id === req.params.agentId;
  if (!isOwner && !isAgent) return res.status(403).json({ message: 'Forbidden' });
  const msgs = await db.getInternalMessages(req.params.agentId);
  res.json(msgs);
});

// Send internal message (owner or agent)
app.post('/api/internal/send', verifyToken, async (req, res) => {
  const { toId, text } = req.body;
  if (!toId || !text) return res.status(400).json({ message: 'Missing fields' });
  await db.saveInternalMessage(req.agent.id, req.agent.name, toId, text);
  io.emit('internal_message', {
    fromId: req.agent.id,
    fromName: req.agent.name,
    toId,
    text,
    created_at: new Date().toISOString()
  });
  res.json({ success: true });
});
// Initiate an outbound chat to a saved contact
app.post('/api/start-chat', verifyToken, async (req, res) => {
  const { phone, message } = req.body;
  if (!phone) return res.status(400).json({ message: 'Missing phone number' });

  const rawPhone = phone.replace(/\D/g, '');
  // try @c.us first, WAHA will handle routing
  const chatId = await db.getChatId(phone) || `${phone}@c.us`;
  const text = message || 'Hello! How can I help you?';

  if (!db.getAssignment(rawPhone)) {
    db.saveAssignment(rawPhone, req.agent.id);
  }

  db.saveMessage(rawPhone, 'agent', text);
  db.saveChatId(rawPhone, `${rawPhone}@c.us`);

  io.emit('reply_sent', { to: rawPhone, text });
  io.emit('chat_assigned', {
    phone: rawPhone,
    agentId: req.agent.id,
    agentName: req.agent.name
  });

  try {
    await axios.post(
      `${process.env.WAHA_API_URL}/api/sendText`,
      { session: process.env.WAHA_SESSION || 'default', chatId, text },
      { headers: { 'X-Api-Key': process.env.WAHA_API_KEY }, timeout: 5000 }
    );
    res.json({ success: true, phone: rawPhone });
  } catch (err) {
    console.log(`⚠️ WAHA unavailable for ${rawPhone}, saved to DB only`);
    res.json({ success: true, phone: rawPhone, devMode: true });
  }
});

app.delete('/api/contacts/:phone', verifyToken, async (req, res) => {
  const phone = decodeURIComponent(req.params.phone);
  const contact = await db.getContact(phone);
  if (!contact) return res.status(404).json({ message: 'Contact not found' });

  // owner can delete any, agent can only delete their own
  if (req.agent.role !== 'owner' && contact.created_by !== req.agent.id) {
    return res.status(403).json({ message: 'You can only delete contacts you created.' });
  }

  await db.deleteContact(phone);
  io.emit('contact_deleted', { phone });
  res.json({ success: true });
});

app.get('/api/auto-reply', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const setting = await db.getAutoReply();
  res.json(setting);
});

app.post('/api/auto-reply', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const { enabled, message, start_time, end_time, active_days } = req.body;
  if (!message || !start_time || !end_time || !active_days) {
    return res.status(400).json({ message: 'Missing fields' });
  }
  await db.saveAutoReply({ enabled, message, start_time, end_time, active_days });
  res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));