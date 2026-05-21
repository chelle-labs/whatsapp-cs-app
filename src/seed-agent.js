require('dotenv').config();
const db = require('./db');
const bcrypt = require('bcryptjs');

async function seed() {
  await db.initDB();

  // Add each of your existing agents here
  const agentsToSeed = [
    {
      id: 'agent_1',
      name: 'Budi',        // ← change to real name
      username: 'budi',       // ← change to real username
      password: 'budi123', // ← plain text, will be hashed below
      role: 'agent',
      active: true,
      online: false,
      available: false
    },
    {
      id: 'agent_2',
      name: 'Sari',        // ← change to real name
      username: 'sari',       // ← change to real username
      password: 'sari123', // ← plain text, will be hashed below
      role: 'agent',
      active: true,
      online: false,
      available: false
    },
    {
      id: 'agent_3',
      name: 'Dodi',        // ← change to real name
      username: 'dodi',       // ← change to real username
      password: 'dodi123', // ← plain text, will be hashed below
      role: 'agent',
      active: true,
      online: false,
      available: false
    },
    // add more agents here if you have them...
  ];

  for (const agent of agentsToSeed) {
    await db.saveAgent({
      ...agent,
      password: bcrypt.hashSync(agent.password, 10)
    });
    console.log(`✅ Seeded agent: ${agent.username}`);
  }

  process.exit(0);
}
seed();