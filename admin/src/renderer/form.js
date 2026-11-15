// A ficha mora em shared/meta-form.js (o Admin e o servidor usam a mesma); aqui ela recebe as
// obras do catálogo do canal.
import { metaForm as sharedMetaForm, lookupPatch, lookupPanel } from './shared/meta-form.js';
import { works } from './state.js';

export const metaForm = (o) => sharedMetaForm({ works: works(), ...o });
export { lookupPatch, lookupPanel };
