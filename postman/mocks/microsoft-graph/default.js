// Local stand-in for documented Graph app-folder operations, not Microsoft authentication.
// See docs/onedrive-sync-design.md and the simulation context for evidence and limits.
const http = require('http');
const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost');
  const send = (status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(data === undefined ? undefined : JSON.stringify(data));
  };
  if (req.method === 'POST' && path.pathname === '/control') {
    const state = { files: {}, failure: 0, downloadBase: '', ...req.body };
    await pm.state.set('microsoft-graph.state', state);
    return send(200, { reset: true });
  }
  const state = await pm.state.get('microsoft-graph.state') || { files: {}, failure: 0, downloadBase: '' };
  if (state.failure) return send(state.failure, { error: { code: 'simulatedFailure' } }, state.failure === 429 ? { 'Retry-After': '120' } : {});
  if (req.method === 'GET' && path.pathname === '/me/drive/special/approot') return send(200, { id: 'app-root', folder: {} });
  if (req.method === 'GET' && path.pathname === '/me/drive/items/app-root/children') {
    const values = Object.values(state.files).map(c => ({ id: c.id, name: `little-days-${c.id}.json`, file: {}, eTag: `"${c.id}-${JSON.stringify(c).length}"` }));
    const offset = Number(path.searchParams.get('$skiptoken') || 0);
    const page = { value: values.slice(offset, offset + 2) };
    if (offset + 2 < values.length) page['@odata.nextLink'] = `${state.downloadBase}/me/drive/items/app-root/children?$skiptoken=${offset + 2}`;
    return send(200, page);
  }
  const upload = /^\/me\/drive\/items\/app-root:\/little-days-([a-f0-9-]{36})\.json:\/content$/.exec(path.pathname);
  if (req.method === 'PUT' && upload) {
    const body = req.body;
    if (!body || body.id !== upload[1] || body.version !== 1) return send(400, { error: { code: 'invalidRequest' } });
    state.files[body.id] = body;
    await pm.state.set('microsoft-graph.state', state);
    return send(201, { id: body.id, name: `little-days-${body.id}.json`, file: {} });
  }
  const item = /^\/me\/drive\/items\/([a-f0-9-]{36})$/.exec(path.pathname);
  if (item) {
    if (!state.files[item[1]]) return send(404, { error: { code: 'itemNotFound' } });
    if (req.method === 'GET') return send(200, { id: item[1], '@microsoft.graph.downloadUrl': `${state.downloadBase}/download/${item[1]}` });
    if (req.method === 'DELETE') {
      delete state.files[item[1]];
      await pm.state.set('microsoft-graph.state', state);
      return send(204);
    }
  }
  const download = /^\/download\/([a-f0-9-]{36})$/.exec(path.pathname);
  if (req.method === 'GET' && download) {
    if (req.headers.authorization || req.headers.cookie) return send(400, { error: { code: 'downloadMustNotReceiveCredentials' } });
    return state.files[download[1]] ? send(200, state.files[download[1]]) : send(404, { error: { code: 'itemNotFound' } });
  }
  send(501, { error: { code: 'notModeled' } });
});
server.listen(process.env.PORT || 4510);
