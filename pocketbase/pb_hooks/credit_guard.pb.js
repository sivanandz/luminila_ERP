/// <reference path="../pb_data/types.d.ts" />

// A record hook handler must call e.next() or the save never runs.
onRecordCreate((e) => {
  const guard = require(__hooks + '/credit_guard_lib.js');
  const r = e.record;
  guard.assertWithin(e.app, r.getString('original_invoice_item'), r.getFloat('quantity'), r.id);
  e.next();
}, 'credit_note_items');

onRecordUpdate((e) => {
  const guard = require(__hooks + '/credit_guard_lib.js');
  const r = e.record;
  guard.assertWithin(e.app, r.getString('original_invoice_item'), r.getFloat('quantity'), r.id);
  e.next();
}, 'credit_note_items');

// A cancelled note releases allowance, so un-cancelling it must re-check.
onRecordUpdate((e) => {
  const guard = require(__hooks + '/credit_guard_lib.js');
  const r = e.record;
  if (r.original().getString('status') !== 'cancelled' || r.getString('status') === 'cancelled') {
    e.next();
    return;
  }
  const byLine = {};
  for (const item of e.app.findRecordsByFilter('credit_note_items', 'credit_note = {:id}', '', 1000, 0, { id: r.id })) {
    const line = item.getString('original_invoice_item');
    if (!line) continue;
    byLine[line] = (byLine[line] || 0) + item.getFloat('quantity');
  }
  for (const lineId of Object.keys(byLine)) {
    const line = guard.invLine(e.app, lineId);
    if (!line) continue;
    if (guard.credited(e.app, lineId, '') + byLine[lineId] > line.getFloat('quantity')) {
      throw new BadRequestError('Cannot reactivate this credit note: it would exceed the invoiced quantity.');
    }
  }
  e.next();
}, 'credit_notes');
