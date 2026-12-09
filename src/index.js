'use strict';
const { startApp } = require('./app');

startApp({ roonDisabled: process.env.ROON_DISABLED === '1' }).then(app => {
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { app.stop(); process.exit(0); });
}).catch(e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${e.port} is already in use. Set PORT to another port.` : e);
  process.exit(1);
});
