// worker.mjs — the engine off the main thread: a page of a long document
// takes some 10 ms, a first look up to a second. The first message brings the
// addresses of the files (content-hashed by the build).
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
