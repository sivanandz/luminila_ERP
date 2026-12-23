/// <reference path="../pb_data/types.d.ts" />

/**
 * Over-return on credit notes. The client pre-check in createReturnFromInvoice
 * (and the JS hook in pb_hooks/credit_guard.pb.js) both read a snapshot, so
 * concurrent returns all saw the same remaining quantity and none could
 * serialize the other: 10 parallel returns on a line of 3 stored 4.
 *
 * SQLite triggers run inside the write transaction, so they are the atomic
 * guard every writer passes through (REST, scripts, restore, route):
 * - credit_note_items_cap_insert / _update: reject an item whose non-cancelled
 *   siblings plus itself exceed the invoiced line quantity.
 * - credit_notes_reactivate_cap: a cancelled note releases allowance, so
 *   un-cancelling it must re-check the cap of its items.
 * - credit_notes_cancel_guard: only a pending note may be cancelled. An
 *   approved note has already moved stock (restock/quarantine) and may have
 *   paid out a refund, so cancelling it would release its allowance while the
 *   effects remain. The UI helper refuses this; REST did not.
 *
 * The hook stays as the readable-message layer: trigger errors surface as a
 * generic "Failed to create record." with the detail only in the API logs.
 */

migrate((app) => {
  app.db().newQuery(`
    CREATE TRIGGER IF NOT EXISTS credit_note_items_cap_insert
    BEFORE INSERT ON credit_note_items
    WHEN NEW.original_invoice_item != ''
    BEGIN
      SELECT RAISE(ABORT, 'Return quantity exceeds the invoiced quantity for this line.')
      WHERE (
        SELECT COALESCE(SUM(ci.quantity), 0)
        FROM credit_note_items ci
        LEFT JOIN credit_notes cn ON cn.id = ci.credit_note
        WHERE ci.original_invoice_item = NEW.original_invoice_item
          AND COALESCE(cn.status, '') != 'cancelled'
      ) + NEW.quantity > (
        SELECT COALESCE(quantity, 0) FROM invoice_items WHERE id = NEW.original_invoice_item
      );
    END
  `).execute();

  app.db().newQuery(`
    CREATE TRIGGER IF NOT EXISTS credit_note_items_cap_update
    BEFORE UPDATE OF quantity, original_invoice_item ON credit_note_items
    WHEN NEW.original_invoice_item != ''
    BEGIN
      SELECT RAISE(ABORT, 'Return quantity exceeds the invoiced quantity for this line.')
      WHERE (
        SELECT COALESCE(SUM(ci.quantity), 0)
        FROM credit_note_items ci
        LEFT JOIN credit_notes cn ON cn.id = ci.credit_note
        WHERE ci.original_invoice_item = NEW.original_invoice_item
          AND ci.id != NEW.id
          AND COALESCE(cn.status, '') != 'cancelled'
      ) + NEW.quantity > (
        SELECT COALESCE(quantity, 0) FROM invoice_items WHERE id = NEW.original_invoice_item
      );
    END
  `).execute();

  app.db().newQuery(`
    CREATE TRIGGER IF NOT EXISTS credit_notes_reactivate_cap
    BEFORE UPDATE OF status ON credit_notes
    WHEN OLD.status = 'cancelled' AND NEW.status != 'cancelled'
    BEGIN
      SELECT RAISE(ABORT, 'Cannot reactivate this credit note: it would exceed the invoiced quantity.')
      WHERE EXISTS (
        SELECT 1 FROM (
          SELECT ci.original_invoice_item AS line_id, SUM(ci.quantity) AS note_qty
          FROM credit_note_items ci WHERE ci.credit_note = NEW.id
          GROUP BY ci.original_invoice_item
        ) mine
        WHERE mine.line_id != '' AND mine.note_qty + (
          SELECT COALESCE(SUM(ci.quantity), 0)
          FROM credit_note_items ci
          LEFT JOIN credit_notes cn ON cn.id = ci.credit_note
          WHERE ci.original_invoice_item = mine.line_id
            AND ci.credit_note != NEW.id
            AND COALESCE(cn.status, '') != 'cancelled'
        ) > (SELECT COALESCE(quantity, 0) FROM invoice_items WHERE id = mine.line_id)
      );
    END
  `).execute();

  app.db().newQuery(`
    CREATE TRIGGER IF NOT EXISTS credit_notes_cancel_guard
    BEFORE UPDATE OF status ON credit_notes
    WHEN OLD.status != 'cancelled' AND NEW.status = 'cancelled' AND OLD.status != 'pending'
    BEGIN
      SELECT RAISE(ABORT, 'Only a pending credit note can be cancelled.');
    END
  `).execute();
}, (app) => {
  for (const name of ['credit_note_items_cap_insert', 'credit_note_items_cap_update', 'credit_notes_reactivate_cap', 'credit_notes_cancel_guard']) {
    app.db().newQuery(`DROP TRIGGER IF EXISTS ${name}`).execute();
  }
});
