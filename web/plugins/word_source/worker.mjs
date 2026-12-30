// Handle layout requests off the main thread. `desk.mjs` also handles
// the fallback when workers are unavailable. A page took 10–100 ms.
// The initial document check took up to one second, or up to three
// seconds for kerned text when it ran again with the fonts' pairs.
let answer = null;
onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      const [desk, source, word] = await Promise.all(data.urls.map(u => import(u)));
      answer = desk.openDesk({ ...source, docx: word.docx });
      postMessage({ type: 'ready' });
      return;
    }
    const result = answer(data.message);
    postMessage({ id: data.id, result }, result?.bytes ? [result.bytes.buffer] : []);
  } catch (e) { postMessage({ id: data.id ?? null, error: String(e?.message || e) }); }
};
