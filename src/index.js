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

app.post('/webhook', async (req, res) => {
  const body = req.body;
  if (body.event === 'message' && !body.payload?.fromMe) {
    const rawFrom = body.payload?.from;
    const from = rawFrom?.replace('@c.us', '').replace('@lid', '');
    const text = body.payload?.body;
    const hasMedia = body.payload?.hasMedia;
    const mediaUrl = body.payload?.mediaUrl || null;
    const mediaType = body.payload?.mimetype || null;

    if (from) {
      await db.saveChatId(from, rawFrom);
      await db.saveMessage(from, 'customer', text || null, mediaUrl, mediaType);
      const existing = await db.getAssignment(from);
      const agentId = existing?.agent_id || await assignAgent(from);
      const agent = agents.find(a => a.id === agentId);

      io.emit('new_message', {
        from,
        text: text || '📷 Image',
        agentId,
        agentName: agent?.name || null,
        mediaUrl,
        mediaType
      });

      io.emit('owner_new_chat', {
        from,
        text: text || '📷 Image',
        status: 'queued'
      });

      if (agentId) {
        setTimeout(() => {
          io.emit('chat_assigned', {
            phone: from,
            agentId,
            agentName: agent?.name || null
          });
        }, 500);
      }
    }
  }
  res.sendStatus(200);
});

app.post('/webhook', (req, res) => {
  const body = req.body;
  if (body.event === 'message' && !body.payload?.fromMe) {
    const rawFrom = body.payload?.from;
    const from = rawFrom?.replace('@c.us', '').replace('@lid', '');
    const text = body.payload?.body;
    if (from && text) {
      db.saveChatId(from, rawFrom);
      db.saveMessage(from, 'customer', text);
      const existing = db.getAssignment(from);
      const agentId = existing?.agent_id || assignAgent(from);
      activeConversations.add(from);
      console.log(`📨 ${from}: ${text}`);
      io.emit('new_message', { from, text, agentId, agentName: agents.find(a => a.id === agentId)?.name || null });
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
  const assigned = queue
    .filter(q => q.agentId)
    .map(({ phone, agentId }) => {
      const agent = agents.find(a => a.id === agentId);
      return { phone, agentId, agentName: agent?.name || 'Unknown', status: 'queued' };
    });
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
    const chatId = await db.getChatId(to) || `${to}@c.us`;
    const agentName = socket.agentName || null;

    await db.saveMessage(to, 'agent', text, null, null, agentName); // ← pass name
    io.emit('reply_sent', { to, text, senderName: agentName });

    try {
      await axios.post(
        `${process.env.WAHA_API_URL}/api/sendText`,
        { session: process.env.WAHA_SESSION, chatId, text },
        { headers: { 'X-Api-Key': process.env.WAHA_API_KEY } }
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

// Initiate an outbound chat to a saved contact
app.post('/api/start-chat', verifyToken, async (req, res) => {
  const { phone, message } = req.body;
  if (!phone) return res.status(400).json({ message: 'Missing phone number' });

  const rawPhone = phone.replace(/\D/g, '');
  const chatId = db.getChatId(rawPhone) || `${rawPhone}@c.us`;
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
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const phone = decodeURIComponent(req.params.phone);
  await db.deleteContact(phone);
  io.emit('contact_deleted', { phone });
  res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));