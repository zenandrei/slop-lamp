// Summarize a C2PA manifest store (c2pa-rs JSON shape) into the fields we show. Shared by CLI + extension.
// IPTC digital source types. algorithmicMedia (formulas, fractals) is deliberately not here: it isn't AI.
const MADE = 'trainedAlgorithmicMedia', EDITED = 'compositeWithTrainedAlgorithmicMedia';

export function summarize(store) {
  const active = store.manifests?.[store.active_manifest];
  if (!active) return null;
  const actions = (active.assertions || [])
    .filter((a) => a.label?.startsWith('c2pa.actions'))
    .flatMap((a) => a.data?.actions || []);
  const sources = actions.map((a) => a.digitalSourceType).filter(Boolean);
  const types = [...new Set(sources.map((s) => s.split('/').pop()))];
  const statuses = store.validation_results?.activeManifest || {};
  const failures = (statuses.failure || []).map((s) => s.code);
  const sig = active.signature_info || {};
  return {
    signer: sig.common_name || sig.issuer || '?',
    issuer: sig.issuer,
    signedAt: sig.time,
    generator: (active.claim_generator_info || []).map((g) => `${g.name}${g.version ? ' ' + g.version : ''}`).join(', ') || active.claim_generator,
    title: active.title,
    actions: actions.map((a) => a.action),
    aiGenerated: types.includes(MADE),
    aiEdited: types.includes(EDITED),
    // Model / tool named inside the actions (e.g. BytePlus puts model_name, OpenAI/Google put softwareAgent)
    model: [...new Set(actions.flatMap((a) => [a.parameters?.model_name, a.parameters?.model, a.softwareAgent?.name ?? a.softwareAgent]).filter((x) => typeof x === 'string'))].join(', ') || undefined,
    // Anthropic signs files Claude hands back with a custom action: "may have created or modified the file"
    claudeProvided: actions.some((a) => a.action === 'com.anthropic.claude.provided'),
    digitalSourceTypes: types,
    ingredients: (active.ingredients || []).length,
    manifests: Object.keys(store.manifests || {}).length,
    validationState: store.validation_state, // Invalid | Valid | Trusted
    trusted: store.validation_state === 'Trusted',
    failures,
  };
}


const FAILURE_TEXT = {
  'assertion.dataHash.mismatch': 'The pixels changed after it was signed',
  'assertion.bmffHash.mismatch': 'The video changed after it was signed',
  'signingCredential.untrusted': "The signer isn't on the C2PA trust list",
  'signingCredential.expired': 'The signing certificate had expired',
  'assertion.action.malformed': 'An edit record is malformed',
};
export const describeFailure = (code) => FAILURE_TEXT[code] || code;
