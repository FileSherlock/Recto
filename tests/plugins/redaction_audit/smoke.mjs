// redaction_audit's steps in the browser smoke test (tests/smoke/smoke.mjs).

export async function exercise(page, doc, note) {
  if (!await page.$('#toggle-ra-tool')) return;
  if (doc.num_pages > 25) {
    // A 340-page scan: check the panel UI + pages 1-3 in the worker
    await page.evaluate(() => {
      document.getElementById('ra-panel').classList.remove('hidden');
      RedactionAudit.run({ force: true, pages: '1-3' });
    });
  } else {
    await page.evaluate(() => RedactionAudit.open());
  }
  await page.waitForFunction(
    () => !RedactionAudit.state.running && (RedactionAudit.state.report !== null || RedactionAudit.state.nonPdf || RedactionAudit.state.error !== null),
    { timeout: 60000 }
  );
  const err = await page.evaluate(() => RedactionAudit.state.error);
  if (err) throw new Error(`RedactionAudit error: ${err}`);

  if (doc.name === 'vector') {
    await page.evaluate(() => document.getElementById('ra-lang').click());
    await page.waitForFunction(
      () => !RedactionAudit.state.running && (RedactionAudit.state.reportLang === 'de' || RedactionAudit.state.error !== null),
      { timeout: 60000 }
    );
    await page.evaluate(() => document.getElementById('ra-lang').click());
    await page.waitForFunction(
      () => !RedactionAudit.state.running && (RedactionAudit.state.reportLang === 'en' || RedactionAudit.state.error !== null),
      { timeout: 60000 }
    );
    const triageOk = await page.evaluate(async () => {
      const t = await RedactionAudit.triage();
      return t && t.command === 'triage' && typeof t.redactor?.tool === 'string';
    });
    if (!triageOk) throw new Error('RedactionAudit.triage() failed in browser worker');
  }
  const summary = await page.evaluate(() => {
    if (RedactionAudit.state.nonPdf) return 'audit skipped (image)';
    const r = RedactionAudit.state.report;
    return `audit ${r.summary.overall} (${r.summary.bars} bars, ${r.redactor?.tool || 'unknown'})`;
  });
  note.push(summary);
  await page.evaluate(() => RedactionAudit.close());
}

export async function quiesce(page) {
  if (!await page.$('#toggle-ra-tool')) return;
  await page.evaluate(() => RedactionAudit.cancel());
  await page.waitForFunction(() => !RedactionAudit.state.running);
}
