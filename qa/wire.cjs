function payload(text) {
  const frame = text.match(/^(`{3,})text\n([\s\S]*)\n\1$/);
  const raw = frame ? frame[2] : text;
  try { const value = JSON.parse(raw); if (typeof value.localWorkspaceTask === 'string') return value.localWorkspaceTask; }
  catch { /* Legacy ordinary task text. */ }
  return raw;
}
module.exports = {payload};
