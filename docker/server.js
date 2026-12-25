// Containers remember the command they were created with, and before the startup
// checks existed that was `node server.js`. So this file keeps that name and leads
// to the checks; Next's own server is next-server.js.
import("./start.mjs").catch((err) => {
  console.error(err);
  process.exit(1);
});
