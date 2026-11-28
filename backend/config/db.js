import mongoose from 'mongoose';
import dns from 'dns';
import Topic from '../models/Topic.js';
import Document from '../models/Document.js';

// Fix querySrv ECONNREFUSED on Windows / router DNS for MongoDB Atlas
dns.setServers(['8.8.8.8', '1.1.1.1']);

/**
 * Safely reconcile legacy MongoDB indexes on startup so stale global or
 * analysisId-based unique indexes never block per-entity ingestion or topics.
 */
const reconcileCollectionIndexes = async () => {
  // 1. Topics collection: drop legacy analysisId_1_name_1 and ensure { entityId: 1, name: 1 } unique
  try {
    const topicIndexes = await Topic.collection.indexes();
    for (const idx of topicIndexes) {
      if (idx.name === 'analysisId_1_name_1' || (idx.key && 'analysisId' in idx.key)) {
        await Topic.collection.dropIndex(idx.name);
        console.log(`[DB Index Cleanup] Dropped stale topics index: ${idx.name}`);
      }
    }
    await Topic.collection.createIndex({ entityId: 1, name: 1 }, { unique: true });
  } catch (err) {
    console.warn(`[DB Index Cleanup] Topics index reconciliation warning: ${err.message}`);
  }

  // 2. Documents collection: drop any global unique index on url/canonicalUrl/contentHash without entityId
  try {
    const docIndexes = await Document.collection.indexes();
    const dedupFields = ['url', 'canonicalUrl', 'contentHash'];
    for (const idx of docIndexes) {
      if (!idx.unique || idx.name === '_id_') continue;
      const keyFields = Object.keys(idx.key || {});
      const hasDedupField = dedupFields.some((f) => keyFields.includes(f));
      const hasEntityId = keyFields.includes('entityId');
      if (hasDedupField && !hasEntityId) {
        await Document.collection.dropIndex(idx.name);
        console.log(`[DB Index Cleanup] Dropped global unique documents index: ${idx.name}`);
      }
    }
    await Document.collection.createIndex({ entityId: 1, canonicalUrl: 1 });
    await Document.collection.createIndex({ entityId: 1, contentHash: 1 });
  } catch (err) {
    console.warn(`[DB Index Cleanup] Documents index reconciliation warning: ${err.message}`);
  }
};

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(process.env.MONGODB_URI);
    console.log(`MongoDB Connected: ${conn.connection.host}`);
    await reconcileCollectionIndexes();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
};

export default connectDB;
