// src/config/db.js
const mongoose = require('mongoose');
const config = require('./env');

let isConnected = false;

async function connectDB() {
  if (isConnected) return mongoose.connection;

  if (!config.db.uri) {
    throw new Error(
      '[db] MONGODB_URI is not set. Get the connection string from MongoDB Atlas ' +
        '→ Connect → Drivers, and add it in Render → Environment.'
    );
  }

  mongoose.set('strictQuery', true);

  // Surface connection problems instead of letting requests hang.
  mongoose.connection.on('error', (err) => {
    console.error('[db] connection error:', err.message);
  });
  mongoose.connection.on('disconnected', () => {
    isConnected = false;
    console.warn('[db] disconnected');
  });
  mongoose.connection.on('reconnected', () => {
    isConnected = true;
    console.log('[db] reconnected');
  });

  await mongoose.connect(config.db.uri, {
    serverSelectionTimeoutMS: config.db.serverSelectionTimeoutMS,
    maxPoolSize: 10,
  });

  isConnected = true;
  console.log(`✅ [db] connected to "${mongoose.connection.name}"`);
  return mongoose.connection;
}

async function disconnectDB() {
  if (!isConnected) return;
  await mongoose.connection.close();
  isConnected = false;
}

function dbStatus() {
  const states = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  return states[mongoose.connection.readyState] || 'unknown';
}

module.exports = { connectDB, disconnectDB, dbStatus };
