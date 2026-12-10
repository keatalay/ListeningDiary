'use strict';
// Prints a pairing code for a diary running without the Mac app (Docker or
// `npm start`), where there is no menu bar to show one:
//   npm run pair            (or: docker exec <container> node src/pair-cli.js)
// Uses the same DB_PATH / DATA_DIR as the running diary.
const path = require('path');
const { openDb } = require('./db');
const { newCode } = require('./pairing');

const dataDir = process.env.DATA_DIR || null;
const db = openDb(process.env.DB_PATH || (dataDir ? path.join(dataDir, 'listeningdiary.db') : undefined));
const { code, expires } = newCode(db);
console.log(`Pairing code: ${code.slice(0, 3)} ${code.slice(3)}`);
console.log(`Enter it on the other device by ${new Date(expires).toLocaleTimeString()}. It works once.`);
db.close();
