/// <reference path="../pb_data/types.d.ts" />

/**
 * Audit 2026-11-23, FIN-1: `campaign-attribution.ts` is the app's campaign
 * model (title, category, promo, funnel counters) but `whatsapp_campaigns` only
 * had name/channel/dates/budget/status. PocketBase silently drops unknown body
 * fields, so every campaign write lost its metrics, and the local status values
 * ("active"/"paused") are not in the select. This adds the columns the model
 * writes; the code maps its status names onto the existing enum.
 */

const COUNT_FIELDS = [
  'total_recipients',
  'sent_count',
  'delivered_count',
  'read_count',
  'replied_count',
  'orders_converted',
];
const TEXT_FIELDS = ['title', 'category', 'promo_code', 'target_segment', 'notes'];
const DATE_FIELDS = ['scheduled_at', 'completed_at'];
const NUMBER_FIELDS = ['discount_percent', 'attributed_revenue'];

migrate((app) => {
  const col = app.findCollectionByNameOrId('whatsapp_campaigns');
  if (!col) return;
  for (const name of TEXT_FIELDS) {
    if (!col.fields.getByName(name)) col.fields.add(new Field({ name, type: 'text' }));
  }
  for (const name of DATE_FIELDS) {
    if (!col.fields.getByName(name)) col.fields.add(new Field({ name, type: 'date' }));
  }
  for (const name of [...COUNT_FIELDS, ...NUMBER_FIELDS]) {
    if (!col.fields.getByName(name)) col.fields.add(new Field({ name, type: 'number' }));
  }
  app.save(col);
}, (app) => {
  const col = app.findCollectionByNameOrId('whatsapp_campaigns');
  if (!col) return;
  for (const name of [...TEXT_FIELDS, ...DATE_FIELDS, ...COUNT_FIELDS, ...NUMBER_FIELDS]) {
    const field = col.fields.getByName(name);
    if (field) col.fields.removeById(field.id);
  }
  app.save(col);
});
