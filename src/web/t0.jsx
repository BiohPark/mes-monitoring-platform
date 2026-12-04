import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

function App() {
  const [d, setD] = useState(null);
  useEffect(() => { fetch('/api/v1/t0').then(r => r.json()).then(setD, () => setD({ error: true })); }, []);
  return <main><h1>EMS T0</h1><pre id="t0">{d ? JSON.stringify(d, null, 2) : 'loading'}</pre></main>;
}
createRoot(document.getElementById('root')).render(<App />);
