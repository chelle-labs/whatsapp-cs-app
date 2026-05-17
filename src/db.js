const Database = require('better-sqlite3');
const db = new Database('cs_app.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS assignments (
    phone TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT NOT NULL,
    sender TEXT NOT NULL,
    text TEXT,
    media_url TEXT,
    media_type TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS contacts (
    phone TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS chat_ids (
    phone TEXT PRIMARY KEY,
    raw_chat_id TEXT NOT NULL
  );
`);

function getAssignment(phone) {
  return db.prepare('SELECT * FROM assignments WHERE phone = ?').get(phone);
}

function saveAssignment(phone, agentId) {
  db.prepare('INSERT OR REPLACE INTO assignments (phone, agent_id) VALUES (?, ?)').run(phone, agentId);
}

function saveMessage(phone, sender, text, mediaUrl = null, mediaType = null) {
  db.prepare('INSERT INTO messages (phone, sender, text, media_url, media_type) VALUES (?, ?, ?, ?, ?)')
    .run(phone, sender, text, mediaUrl, mediaType);
}

function getMessages(phone) {
  return db.prepare('SELECT sender, text, media_url, media_type, created_at FROM messages WHERE phone = ? ORDER BY created_at ASC')
    .all(phone)
    .map(msg => ({
      ...msg,
      created_at: msg.created_at?.replace(' ', 'T') + 'Z'
    }));
}

function getAllPhones() {
  return db.prepare('SELECT DISTINCT phone FROM assignments').all().map(r => r.phone);
}

module.exports = { getAssignment, saveAssignment, saveMessage, getMessages, getAllConversations, saveChatId, getChatId, getAllPhones };

function getAllConversations(agentId) {
  const assignments = db.prepare('SELECT phone FROM assignments WHERE agent_id = ?').all(agentId);
  return assignments.map(({ phone }) => ({
    phone,
    messages: getMessages(phone)
  }));
}

function saveChatId(phone, rawChatId) {
  db.prepare('INSERT OR REPLACE INTO chat_ids (phone, raw_chat_id) VALUES (?, ?)').run(phone, rawChatId);
}

function getChatId(phone) {
  return db.prepare('SELECT raw_chat_id FROM chat_ids WHERE phone = ?').get(phone)?.raw_chat_id;
}

function reassignChats(fromAgentId, toAgentId) {
  db.prepare('UPDATE assignments SET agent_id = ? WHERE agent_id = ?').run(toAgentId, fromAgentId);
}

function getPhonesByAgent(agentId) {
  return db.prepare('SELECT phone FROM assignments WHERE agent_id = ?').all(agentId).map(r => r.phone);
}

function saveContact(phone, name) {
  db.prepare('INSERT OR REPLACE INTO contacts (phone, name) VALUES (?, ?)').run(phone, name);
}

function getContact(phone) {
  return db.prepare('SELECT * FROM contacts WHERE phone = ?').get(phone);
}

function getAllContacts() {
  return db.prepare('SELECT * FROM contacts').all();
}

module.exports = { getAssignment, saveAssignment, saveMessage, getMessages, getAllConversations, saveChatId, getChatId, getAllPhones, reassignChats, getPhonesByAgent, saveContact, getContact, getAllContacts };