// Usage: node scripts/purge_demo_artifacts.js /path/to/fixture-manifest.json
// Run on the local PocketBase instance (127.0.0.1:8091) with other writers stopped.
// The operator must keep the manifest outside tenant control and record IDs from
// trusted fixture creation on this instance. Never build it from SKU or notes.
// Format: a JSON object mapping collection names below to arrays of fixture IDs.
const { readFileSync } = require('node:fs');

const DELETE_ORDER = [
  'stock_discrepancies',
  'stock_movements',
  'sale_items',
  'sales_order_items',
  'product_attribute_values',
  'product_variants',
  'products',
];

function readManifest(path) {
  if (!path) throw new Error('A trusted fixture manifest path is required.');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      !Object.keys(manifest).length ||
      Object.entries(manifest).some(([name, ids]) =>
        !DELETE_ORDER.includes(name) || !Array.isArray(ids) || !ids.length ||
        ids.some(id => typeof id !== 'string' || !/^[a-z0-9]{15}$/.test(id)) ||
        new Set(ids).size !== ids.length)) {
    throw new Error('Expected supported collection names mapped to nonempty arrays of unique PocketBase record IDs.');
  }
  return manifest;
}

async function purgeDemoArtifacts() {
  const manifest = readManifest(process.argv[2]);
  const { POCKETBASE_SUPERUSER_EMAIL: email, POCKETBASE_SUPERUSER_PASSWORD: password } = process.env;
  if (!email || !password) throw new Error('Set POCKETBASE_SUPERUSER_EMAIL and POCKETBASE_SUPERUSER_PASSWORD.');

  const PocketBase = require('pocketbase').default || require('pocketbase');
  const pb = new PocketBase('http://127.0.0.1:8091');
  await pb.collection('_superusers').authWithPassword(email, password);
  const collections = await pb.collections.getFullList();

  for (const name of DELETE_ORDER) {
    if (!Object.hasOwn(manifest, name)) continue;
    const target = collections.find(collection => collection.name === name);
    if (!target) throw new Error(`Missing fixture collection: ${name}`);

    for (const id of manifest[name]) {
      // PocketBase can cascade deletes or clear optional relations. Refuse to
      // delete while any stored reference remains, even in other collections.
      for (const source of collections) {
        if (source.type === 'view') continue;
        for (const field of source.fields) {
          if (field.type !== 'relation' || field.collectionId !== target.id) continue;
          const operator = field.maxSelect > 1 ? '?=' : '=';
          const filter = pb.filter(`${field.name} ${operator} {:id}`, { id });
          const references = await pb.collection(source.id).getList(1, 1, { filter, skipTotal: true });
          if (references.items.length) {
            throw new Error(`Cannot purge ${name}/${id}: a reference remains in ${source.name}.`);
          }
        }
      }
      await pb.collection(target.id).delete(id);
      console.log(`Purged fixture: ${name}/${id}`);
    }
  }
}

purgeDemoArtifacts().catch(err => {
  console.error('Purge stopped:', err.message);
  process.exitCode = 1;
});
