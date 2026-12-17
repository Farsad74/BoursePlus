// Passenger can start from a different working directory than the application root.
process.chdir(__dirname);
import('./dist/server.js').catch((error) => {
  console.error('Application startup failed', error.code || error.name);
  process.exit(1);
});
