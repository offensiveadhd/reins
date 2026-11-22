// Tells the probe what this document thinks its origin is. With ?frame=1 it does nothing
// itself and puts the same page in a sandboxed frame instead, whose origin is opaque.
const q = new URLSearchParams(location.search);
const port = q.get('port');
if (q.get('frame')) {
  const f = document.createElement('iframe');
  f.setAttribute('sandbox', 'allow-scripts');
  f.src = `page.html?port=${port}&case=sandboxed-frame`;
  document.body.append(f);
} else {
  let parsed;
  try {
    parsed = new URL(location.href).origin;
  } catch (e) {
    parsed = `error: ${e.message}`;
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?case=${q.get('case')}`);
  ws.onopen = () =>
    ws.send(JSON.stringify({ href: location.href.replace(/\?.*$/, ''), locationOrigin: location.origin, selfOrigin: self.origin, urlParserOrigin: parsed, top: window.top === window }));
}
