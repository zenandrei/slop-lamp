// One verdict per media item, from all signals. Ordered by how strong the evidence is.
// tone: ai | broken | claude | mark | signed | none. It drives the colour in the overlay.

const nice = (s) => (s || '').replace(/\s+Media (Service|Processing Services)$/, '').replace(/^certificate@byteplus\.com$/, 'BytePlus');

export function verdict(r) {
  const c = r.c2pa;
  const who = nice(c?.signer);
  const ai = c?.aiGenerated || c?.aiEdited;
  if (ai && c.validationState !== 'Invalid') {
    const model = c.model?.split(', ')[0];
    // "Valid" only means the signature fits the file. Whose signature it is, only the trust list can say.
    const sub = c.trusted ? (model ? `${who}, ${model}` : `Signed by ${who}`) : `${who}, signer not verified`;
    return { tone: 'ai', title: c.aiGenerated ? 'Made with AI' : 'Edited with AI', sub };
  }
  if (r.imwm?.detected) return { tone: 'mark', title: 'Hidden watermark', sub: r.imwm.label.replace(/ \(invisible-watermark.*\)$/, '') };
  if (r.videoseal?.detected) return { tone: 'mark', title: 'Hidden watermark', sub: 'Meta Video Seal' };
  if (c?.validationState === 'Invalid') {
    const changed = c.failures.some((f) => /Hash\.mismatch$/.test(f));
    const title = ai ? (changed ? 'AI credential, altered' : 'AI credential, not valid') : 'Credential not valid';
    return { tone: 'broken', title, sub: changed ? `Names ${who}, but the file has changed since` : "The credential doesn't check out" };
  }
  if (c?.claudeProvided) return { tone: 'claude', title: 'Passed through Claude', sub: c.trusted ? 'Claude may have made or edited it' : `According to ${who}, signer not verified` };
  if (c) return { tone: 'signed', title: 'Signed', sub: c.trusted ? who : `${who}, signer not verified` };
  return { tone: 'none', title: 'No signals found', sub: 'No credentials or known watermarks' };
}
