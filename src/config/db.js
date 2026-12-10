const { Pool } = require('pg');
const env = require('./env');

const pool = new Pool({
  connectionString: env.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

pool.on('error', (error) => console.error(JSON.stringify({ level: 'error', event: 'postgres_pool_error', code: error.code || 'UNKNOWN' })));
module.exports = pool;
