require('dotenv').config();
const express = require('express');
const axios = require('axios');
const http = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const agents = require('./agents');
const db = require('./db');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const activeConversations = new Set();
const multer = require('multer');
const upload = multer({ dest: 'uploads/' });


app.use(express.json());
app.use(express.static('public'));

const queue = [];
const conversations = {};
const customerChatIds = {};

function assignAgent(phone) {
  if (db.getAssignment(phone)) {
    const existing = db.getAssignment(phone);
    const agent = agents.find(a => a.id === existing.agent_id);
    if (agent?.online && agent?.available) {
      agent.available = false;
      console.log(`✅ Returning customer ${phone} → ${agent.name}`);
      return agent.id;
    } else {
      if (!queue.find(q => q.phone === phone)) {
        queue.push({ phone, agentId: existing.agent_id });
        console.log(`⏳ Queued for ${agent?.name}: ${phone}`);
      }
      return existing.agent_id;
    }
  }

  const agent = agents.find(a => a.online && a.available);
  if (agent) {
    agent.available = false;
    db.saveAssignment(phone, agent.id);
    console.log(`✅ New customer ${phone} → ${agent.name}`);
    return agent.id;
  }

  const onlineAgent = agents.find(a => a.online);
  if (onlineAgent) {
    if (!queue.find(q => q.phone === phone)) {
      queue.push({ phone, agentId: onlineAgent.id });
      console.log(`⏳ Queued for ${onlineAgent.name}: ${phone}`);
    }
    db.saveAssignment(phone, onlineAgent.id);
    return onlineAgent.id;
  }

  if (!queue.find(q => q.phone === phone)) {
    queue.push({ phone, agentId: null });
    console.log(`⏳ Queued (no agent): ${phone}`);
  }
  return null;
}
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const agent = agents.find(a => a.username === username);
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

function tryAssignQueue(agent) {
  let idx = queue.findIndex(q => q.agentId === agent.id);
  if (idx === -1) idx = queue.findIndex(q => q.agentId === null);
  if (idx === -1 || !agent.online || !agent.available) return;

  const { phone } = queue.splice(idx, 1)[0];
  agent.available = false;

  const existing = db.getAssignment(phone);
  if (!existing) db.saveAssignment(phone, agent.id);

  console.log(`🔔 Queue: ${agent.name} → ${phone}`);

  const msgs = db.getMessages(phone);
  const lastMsg = msgs.slice(-1)[0]?.text || '';

  io.emit('chat_assigned', { phone, agentId: agent.id, agentName: agent.name });
  io.emit('new_message', { from: phone, text: lastMsg, agentId: agent.id, agentName: agent.name });
}

app.post('/webhook', (req, res) => {
  const body = req.body;
  if (body.event === 'message' && !body.payload?.fromMe) {
    const rawFrom = body.payload?.from;
    const from = rawFrom?.replace('@c.us', '').replace('@lid', '');
    const text = body.payload?.body;
    const hasMedia = body.payload?.hasMedia;
    const mediaUrl = body.payload?.mediaUrl || null;
    const mediaType = body.payload?.mimetype || null;

    if (from) {
      db.saveChatId(from, rawFrom);
      db.saveMessage(from, 'customer', text || null, mediaUrl, mediaType);
      const existing = db.getAssignment(from);
      const agentId = existing?.agent_id || assignAgent(from);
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

app.get('/api/conversations', verifyToken, (req, res) => {
  if (req.agent.role === 'owner') {
    const allPhones = db.getAllPhones();
    const all = allPhones.map(phone => ({
      phone,
      messages: db.getMessages(phone)
    }));
    return res.json(all);
  }


  const all = db.getAllConversations(req.agent.id);
  res.json(all);
});

app.get('/api/messages/:phone', verifyToken, (req, res) => {
  const msgs = db.getMessages(req.params.phone);
  res.json(msgs);
});


app.get('/api/owner/overview', verifyToken, (req, res) => {
  if (req.agent.username !== 'owner') return res.status(403).json({ message: 'Forbidden' });

  const assigned = Object.entries(conversations).map(([phone, agentId]) => {
    const agent = agents.find(a => a.id === agentId);
    return { phone, agentId, agentName: agent?.name || 'Unknown', status: 'assigned' };
  });

  const queued = queue.map(({ phone, agentId }) => {
    const agent = agents.find(a => a.id === agentId);
    return { phone, agentId, agentName: agent?.name || null, status: 'queued' };
  });

  res.json({ assigned, queued });
});

app.post('/api/close', verifyToken, (req, res) => {
  const { phone } = req.body;
  const agent = agents.find(a => a.id === req.agent.id);
  activeConversations.delete(phone);
  if (agent) {
    agent.available = true;
    tryAssignQueue(agent);
  }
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
    const chatId = db.getChatId(to) || `${to}@c.us`;


    db.saveMessage(to, 'agent', text);
    io.emit('reply_sent', { to, text });

    try {
      await axios.post(
        `${process.env.WAHA_API_URL}/api/sendText`,
        { session: process.env.WAHA_SESSION, chatId, text },
        { headers: { 'X-Api-Key': process.env.WAHA_API_KEY } }
      );
      console.log(`✅ Reply sent to ${to}`);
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

app.get('/api/owner/agent-for/:phone', verifyToken, (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const assignment = db.getAssignment(req.params.phone);
  const agent = agents.find(a => a.id === assignment?.agent_id);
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

app.get('/api/agents', verifyToken, (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const agentList = agents
    .filter(a => a.role === 'agent')
    .map(a => ({
      id: a.id,
      name: a.name,
      online: a.online,
      available: a.available,
      active: a.active,
      chatCount: Object.values(conversations).filter(aid => aid === a.id).length
    }));
  res.json(agentList);
});


app.post('/api/agents', verifyToken, (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const { name, username, password } = req.body;
  if (!name || !username || !password) return res.status(400).json({ message: 'All fields required' });

  const exists = agents.find(a => a.username === username);
  if (exists) return res.status(400).json({ message: 'Username already exists' });

  const newAgent = {
    id: `agent_${Date.now()}`,
    name,
    username,
    password: bcrypt.hashSync(password, 10),
    available: false,
    online: false,
    role: 'agent',
    active: true
  };
  agents.push(newAgent);
  saveAgentsFile();
  console.log(`✅ New agent added: ${name}`);
  res.json({ success: true, agent: { id: newAgent.id, name, username } });
});


app.delete('/api/agents/:agentId', verifyToken, (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });
  const { agentId } = req.params;
  const idx = agents.findIndex(a => a.id === agentId);
  if (idx === -1) return res.status(404).json({ message: 'Agent not found' });
  const agent = agents[idx];
  if (agent.active) return res.status(400).json({ message: 'Deactivate agent first before deleting' });
  agents.splice(idx, 1);
  saveAgentsFile();
  console.log(`🗑️ Agent ${agent.name} deleted`);
  res.json({ success: true });
});

app.post('/api/agents/deactivate', verifyToken, async (req, res) => {
  if (req.agent.role !== 'owner') return res.status(403).json({ message: 'Forbidden' });

  const { agentId, reassignToId } = req.body;

  const agent = agents.find(a => a.id === agentId);
  const newAgent = agents.find(a => a.id === reassignToId);

  if (!agent || !newAgent) return res.status(404).json({ message: 'Agent not found' });
  if (agentId === reassignToId) return res.status(400).json({ message: 'Cannot reassign to same agent' });
  const phones = db.getPhonesByAgent(agentId);
  db.reassignChats(agentId, reassignToId);
  phones.forEach(phone => {
    if (conversations[phone] === agentId) {
      conversations[phone] = reassignToId;
    }
  });

  agent.online = false;
  agent.available = false;
  agent.active = false;

  saveAgentsFile();

  io.emit('chats_reassigned', {
    fromAgentId: agentId,
    toAgentId: reassignToId,
    phones
  });

  console.log(`🔴 ${agent.name} deactivated → chats moved to ${newAgent.name}`);
  res.json({ success: true, reassigned: phones.length });
});

app.post('/api/contacts', verifyToken, (req, res) => {
  const { phone, name } = req.body;
  if (!phone || !name) return res.status(400).json({ message: 'Missing phone or name' });
  db.saveContact(phone, name);
  io.emit('contact_updated', { phone, name });
  res.json({ success: true });
});

app.get('/api/contacts', verifyToken, (req, res) => {
  const contacts = db.getAllContacts();
  res.json(contacts);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));