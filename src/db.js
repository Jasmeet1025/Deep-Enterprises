import { MongoClient } from 'mongodb';

let client;

// Reuses one client, and its connection pool, for the whole process.
export async function getDb() {
  if (!client) {
    const uri = process.env.MONGODB_URI;
    if (!uri) {
      throw new Error('MONGODB_URI is not set. Add your Atlas connection string to .env');
    }
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  }
  await client.connect();
  return client.db(process.env.MONGODB_DB || 'deep_enterprises');
}

export async function closeDb() {
  await client?.close();
  client = undefined;
}
