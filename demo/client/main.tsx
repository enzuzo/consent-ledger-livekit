import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { guestCodeFrom } from '../shared/contracts';
import { App } from './App';
import './styles.css';

// A guest link carries its invitation code after #, which the browser never sends to a server.
// Read it once, then take it out of the address bar and this history entry at once so it is not
// left behind for the next person at this browser. From here it is kept in memory only.
const guestCode = guestCodeFrom(window.location.hash);
if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);

// Opening a guest link in a tab already showing this page changes only the fragment, which does
// not reload the page, so reload it to read the link as above.
window.addEventListener('hashchange', () => {
  if (window.location.hash) window.location.reload();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App guestCode={guestCode} />
  </StrictMode>,
);
