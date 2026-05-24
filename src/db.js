const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5432,
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || '',
  database: process.env.PG_DATABASE || 'cs_app'
});

// ─── Auto-create all tables on startup ─────────────────────
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agents (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      username    TEXT UNIQUE NOT NULL,
      password    TEXT NOT NULL,
      role        TEXT NOT NULL DEFAULT 'agent',
      active      BOOLEAN DEFAULT TRUE,
      online      BOOLEAN DEFAULT FALSE,
      available   BOOLEAN DEFAULT FALSE,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS assignments (
      phone       TEXT PRIMARY KEY,
      agent_id    TEXT NOT NULL REFERENCES agents(id),
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS messages (
      id          SERIAL PRIMARY KEY,
      phone       TEXT NOT NULL,
      sender      TEXT NOT NULL,
      sender_name TEXT DEFAULT NULL,
      text        TEXT,
      media_url   TEXT,
      media_type  TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS contacts (
      phone       TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      created_by  TEXT REFERENCES agents(id),
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      updated_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS chat_ids (
      phone       TEXT PRIMARY KEY,
      raw_chat_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS login_logs (
      id          SERIAL PRIMARY KEY,
      agent_id    TEXT NOT NULL REFERENCES agents(id),
      agent_name  TEXT NOT NULL,
      username    TEXT NOT NULL,
      role        TEXT,
      ip          TEXT,
      user_agent  TEXT,
      logged_in_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log('✅ PostgreSQL tables ready');
}

// ─── Agents ────────────────────────────────────────────────

async function getAllAgents() {
  const { rows } = await pool.query('SELECT * FROM agents ORDER BY created_at ASC');
  return rows;
}

async function getAgentByUsername(username) {
  const { rows } = await pool.query('SELECT * FROM agents WHERE username = $1', [username]);
  return rows[0] || null;
}

async function getAgentById(id) {
  const { rows } = await pool.query('SELECT * FROM agents WHERE id = $1', [id]);
  return rows[0] || null;
}

async function saveAgent(agent) {
  await pool.query(`
    INSERT INTO agents (id, name, username, password, role, active, online, available)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (id) DO UPDATE
    SET name=$2, username=$3, password=$4, role=$5, active=$6, online=$7, available=$8
  `, [agent.id, agent.name, agent.username, agent.password, agent.role, agent.active, agent.online, agent.available]);
}

async function updateAgent(id, fields) {
  // fields = { active: false } etc
  const keys = Object.keys(fields);
  const values = Object.values(fields);
  const setClause = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
  await pool.query(`UPDATE agents SET ${setClause} WHERE id = $${keys.length + 1}`, [...values, id]);
}

async function deleteAgent(id) {
  await pool.query('DELETE FROM agents WHERE id = $1', [id]);
}

// ─── Assignments ───────────────────────────────────────────

async function getAssignment(phone) {
  const { rows } = await pool.query('SELECT * FROM assignments WHERE phone = $1', [phone]);
  return rows[0] || null;
}

async function saveAssignment(phone, agentId) {
  await pool.query(`
    INSERT INTO assignments (phone, agent_id)
    VALUES ($1, $2)
    ON CONFLICT (phone) DO UPDATE SET agent_id = $2
  `, [phone, agentId]);
}

async function getPhonesByAgent(agentId) {
  const { rows } = await pool.query('SELECT phone FROM assignments WHERE agent_id = $1', [agentId]);
  return rows.map(r => r.phone);
}

async function reassignChats(fromAgentId, toAgentId) {
  await pool.query('UPDATE assignments SET agent_id = $1 WHERE agent_id = $2', [toAgentId, fromAgentId]);
}

async function getAllPhones() {
  const { rows } = await pool.query('SELECT DISTINCT phone FROM assignments');
  return rows.map(r => r.phone);
}

// ─── Messages ──────────────────────────────────────────────

async function saveMessage(phone, sender, text, mediaUrl = null, mediaType = null, senderName = null) {
  await pool.query(
    'INSERT INTO messages (phone, sender, sender_name, text, media_url, media_type) VALUES ($1, $2, $3, $4, $5, $6)',
    [phone, sender, senderName, text, mediaUrl, mediaType]
  );
}

async function getMessages(phone) {
  const { rows } = await pool.query(
    'SELECT sender, sender_name, text, media_url, media_type, created_at FROM messages WHERE phone = $1 ORDER BY created_at ASC',
    [phone]
  );
  return rows.map(r => ({
    sender: r.sender,
    sender_name: r.sender_name,
    text: r.text,
    media_url: r.media_url,
    media_type: r.media_type,
    created_at: r.created_at.toISOString()
  }));
}

async function getAllConversations(agentId) {
  const phones = await getPhonesByAgent(agentId);
  return await Promise.all(phones.map(async phone => ({
    phone,
    messages: await getMessages(phone)
  })));
}

// ─── Chat IDs ──────────────────────────────────────────────

async function saveChatId(phone, rawChatId) {
  await pool.query(`
    INSERT INTO chat_ids (phone, raw_chat_id)
    VALUES ($1, $2)
    ON CONFLICT (phone) DO UPDATE SET raw_chat_id = $2
  `, [phone, rawChatId]);
}

async function getChatId(phone) {
  const { rows } = await pool.query('SELECT raw_chat_id FROM chat_ids WHERE phone = $1', [phone]);
  return rows[0]?.raw_chat_id || null;
}

// ─── Contacts ──────────────────────────────────────────────

async function saveContact(phone, name, createdBy = null) {
  await pool.query(`
    INSERT INTO contacts (phone, name, created_by, updated_at)
    VALUES ($1, $2, $3, NOW())
    ON CONFLICT (phone) DO UPDATE SET name = $2, updated_at = NOW()
  `, [phone, name, createdBy]);
}

async function getContact(phone) {
  const { rows } = await pool.query('SELECT * FROM contacts WHERE phone = $1', [phone]);
  return rows[0] || null;
}

async function getAllContacts() {
  const { rows } = await pool.query('SELECT * FROM contacts ORDER BY name ASC');
  return rows;
}

// ─── Login Logs ────────────────────────────────────────────

async function logLogin({ agent_id, agent_name, username, role, ip, user_agent }) {
  await pool.query(`
    INSERT INTO login_logs (agent_id, agent_name, username, role, ip, user_agent)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [agent_id, agent_name, username, role, ip, user_agent]);
}

async function getLoginLogs({ date, agentId } = {}) {
  let query = 'SELECT * FROM login_logs WHERE 1=1';
  const values = [];

  if (date) {
    values.push(date);
    query += ` AND DATE(logged_in_at) = $${values.length}`;
  }
  if (agentId) {
    values.push(agentId);
    query += ` AND agent_id = $${values.length}`;
  }

  query += ' ORDER BY logged_in_at DESC';
  const { rows } = await pool.query(query, values);
  return rows;
}

async function deleteContact(phone) {
  await pool.query('DELETE FROM contacts WHERE phone = $1', [phone]);
}

// ─── Auto Reply ────────────────────────────────────────────

async function getAutoReply() {
  const { rows } = await pool.query('SELECT * FROM auto_reply WHERE id = 1');
  return rows[0] || null;
}

async function saveAutoReply({ enabled, message, start_time, end_time, active_days }) {
  await pool.query(`
    UPDATE auto_reply
    SET enabled = $1, message = $2, start_time = $3, end_time = $4,
        active_days = $5, updated_at = NOW()
    WHERE id = 1
  `, [enabled, message, start_time, end_time, active_days]);
}

async function hasAutoRepliedToday(phone) {
  const { rows } = await pool.query(`
    SELECT 1 FROM auto_reply_log
    WHERE phone = $1 AND session_date = CURRENT_DATE
  `, [phone]);
  return rows.length > 0;
}

async function markAutoReplied(phone) {
  await pool.query(`
    INSERT INTO auto_reply_log (phone, session_date)
    VALUES ($1, CURRENT_DATE)
    ON CONFLICT DO NOTHING
  `, [phone]);
}

// ─── Internal Messages ─────────────────────────────────────

async function saveInternalMessage(fromId, fromName, toId, text) {
  await pool.query(
    'INSERT INTO internal_messages (from_id, from_name, to_id, text) VALUES ($1, $2, $3, $4)',
    [fromId, fromName, toId, text]
  );
}

async function getInternalMessages(agentId) {
  const { rows } = await pool.query(`
    SELECT * FROM internal_messages
    WHERE (from_id = $1 AND to_id = 'owner')
       OR (from_id = 'owner' AND to_id = $1)
    ORDER BY created_at ASC
  `, [agentId]);
  return rows;
}

async function getContactsByAgent(agentId) {
  const { rows } = await pool.query('SELECT * FROM contacts WHERE created_by = $1', [agentId]);
  return rows;
}

// ─── Init & Export ─────────────────────────────────────────

module.exports = {
  pool,

  initDB,
  // agents
  getAllAgents, getAgentByUsername, getAgentById, saveAgent, updateAgent, deleteAgent,
  // assignments
  getAssignment, saveAssignment, getPhonesByAgent, reassignChats, getAllPhones,
  // messages
  saveMessage, getMessages, getAllConversations,
  // chat IDs
  saveChatId, getChatId,
  // contacts
  saveContact, getContact, getAllContacts,
  // login logs
  logLogin, getLoginLogs, deleteContact,

  getAutoReply, saveAutoReply, hasAutoRepliedToday, markAutoReplied,

  saveInternalMessage, getInternalMessages,

  getContactsByAgent
};