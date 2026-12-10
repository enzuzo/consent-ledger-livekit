import { fileURLToPath } from 'node:url';
import { startLocalDemo } from './local-context.js';
import { ConfigError, loadLiveKitConfig } from './context.js';

// --media (npm run meeting-demo:local-media) also connects live audio and video to the LiveKit
// project in LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET. Nothing else is read.
const withMedia = process.argv.includes('--media');

try {
  const livekit = withMedia ? loadLiveKitConfig(process.env) : undefined;
  const demo = await startLocalDemo({ staticDir: fileURLToPath(new URL('../dist/client/', import.meta.url)), livekit });
  console.log(`\nLOCAL TEST ONLY: ${demo.url}`);
  console.log(livekit
    ? 'Simulated Consent Ledger, in-memory SQLite database, no recording. Live audio and video use your LiveKit project (LIVEKIT_* settings only).'
    : 'Simulated Consent Ledger, in-memory SQLite database, no recording. No .env or service credentials are used.');
  console.log('The recording notice is a local test placeholder, not a real notice.');
  console.log('All data is discarded when this server stops.');
  console.log(`Host code: ${demo.hostCode}`);
  console.log('Paste the complete code: eight groups of four letters or numbers, including all hyphens. It works once.');
  console.log('Sign in as Host. On the host page, create a guest link for each person, then open each link in a different browser '
    + 'or browser profile (tabs in one profile share a sign-in), where that guest types their own name. Each link works once.');
  console.log('Guests join the open meeting as soon as they sign in, or else the next one. Each guest chooses Accept, Decline, '
    + 'or Withdraw on their own page, and the host sees those choices update.');
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log('\nStopping the local test server.');
    void demo.close().then(() => {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }, () => {
      console.error('Local test cleanup failed.');
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message
    : (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? 'Port 8787 is in use. Stop the other server before running meeting-demo:local.'
      : 'Could not start the local test server. Check that dependencies are installed and localhost is available.');
  process.exitCode = 1;
}
